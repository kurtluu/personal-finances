import { ApiError } from "./api";
import { accountNameWithMask, dataScope, isDemo, type Db } from "./db";
import { advanceRenewal, getUpcomingBills, inferCadence } from "./recurring";

type Account = { id: number; name: string; type: "checking" | "credit"; balance: number | null };
type Statement = { cardId: number; checkingId: number | null; date: string; amountCents: number };
type Deposit = { accountId: number; name: string; date: string; amount: number };
type Event = { date: string; name: string; amount: number; accountId: number } &
  ({ kind: "income" | "bill"; fromAccountId?: never } | { kind: "payment"; fromAccountId: number });

const dateOf = (date: Date) => date.toISOString().slice(0, 10);
const timeOf = (date: string) => new Date(`${date}T00:00:00Z`).getTime();
const day = 86_400_000;
const addDays = (date: string, days: number) => dateOf(new Date(timeOf(date) + days * day));
const validDate = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(timeOf(value)) && addDays(value, 0) === value;
const cents = (amount: number) => Math.round(amount * 100);

function payDays(month: string, anchors: number[]) {
  return anchors.map(anchor => advanceRenewal(`${month}-01`, "monthly", 0, anchor));
}

function semimonthlyAnchors(dates: string[], latest: string) {
  if (dates.length < 4) return null;
  const datesToMatch = dates.slice(-4);
  const candidates = [...new Set(datesToMatch.flatMap(date => {
    const dayOfMonth = Number(date.slice(-2));
    const lastPossibleDay = addDays(date, 1).slice(-2) === "01" ? 31 : dayOfMonth;
    return Array.from({ length: lastPossibleDay - dayOfMonth + 1 }, (_, index) => dayOfMonth + index);
  }))];
  const month = `${latest.slice(0, 7)}-01`;
  const months = [-2, -1, 0].map(offset => advanceRenewal(month, "monthly", offset).slice(0, 7));
  for (const first of candidates) {
    for (const second of candidates) {
      if (second - first < 8 || second - first > 23) continue;
      const anchors = [first, second];
      const expected = months.flatMap(month => payDays(month, anchors)).filter(date => date <= latest).slice(-4);
      if (expected.length === 4 && expected.every((date, index) => date === datesToMatch[index])) return anchors;
    }
  }
  return null;
}

export function projectIncome(deposits: Deposit[], asOf: string, end: string): Event[] {
  const groups = new Map<string, Map<string, Deposit>>();
  for (const deposit of deposits) {
    if (!validDate(deposit.date) || deposit.date > asOf) continue;
    const key = JSON.stringify([deposit.accountId, deposit.name.trim().toLowerCase()]);
    const dates = groups.get(key) ?? new Map<string, Deposit>();
    const previous = dates.get(deposit.date);
    dates.set(deposit.date, previous ? { ...previous, amount: (cents(previous.amount) + cents(deposit.amount)) / 100 } : deposit);
    groups.set(key, dates);
  }
  return [...groups.values()].flatMap(dates => {
    const ordered = [...dates.keys()].sort();
    const latest = ordered.at(-1)!;
    const { accountId, name, amount } = dates.get(latest)!;
    const anchors = semimonthlyAnchors(ordered, latest);
    const history = ordered.slice(-3);
    const inferred = history.length === 3 ? inferCadence(history) : null;
    const cadence = inferred === "weekly" || inferred === "biweekly" || inferred === "monthly" ? inferred : null;
    const start = `${latest.slice(0, 7)}-01`;
    const anchor = cadence === "monthly" && history.every(date => addDays(date, 1).slice(-2) === "01") ? 31 : null;
    const planned = anchors
      ? Array.from({ length: 5 }, (_, i) => payDays(advanceRenewal(start, "monthly", i).slice(0, 7), anchors)).flat()
        .filter(date => date > latest)
      : cadence ? Array.from({ length: 16 }, (_, i) => advanceRenewal(latest, cadence, i + 1, anchor)) : [];
    const grace = cadence === "monthly" && !anchors ? 4 : 3;
    if (!planned.length || addDays(planned[0], grace) < asOf) return [];
    return planned.filter(date => date > asOf && date <= end)
      .map(date => ({ date, kind: "income", name, amount, accountId }));
  });
}

export function projectBalances(accounts: Account[], events: Event[], asOf: string, days: number) {
  const balances = new Map(accounts.map(account => [account.id, account.balance === null ? null : cents(account.balance)]));
  const accountTypes = new Map(accounts.map(account => [account.id, account.type]));
  const total = (type: Account["type"]) => {
    const known = accounts.filter(account => account.type === type).flatMap(account => balances.get(account.id) ?? []);
    return known.length ? known.reduce((sum, amount) => sum + amount, 0) / 100 : null;
  };
  const change = (id: number, delta: number) => {
    const balance = balances.get(id);
    if (typeof balance === "number") balances.set(id, balance + delta);
  };
  const byDate = new Map<string, Event[]>();
  for (const event of events) {
    const list = byDate.get(event.date) ?? [];
    list.push(event);
    byDate.set(event.date, list);
  }
  const snapshot = (date: string, events: Event[]) => ({
    date, checking: total("checking"), credit: total("credit"), events,
    balances: Object.fromEntries(accounts.map(({ id }) => {
      const value = balances.get(id);
      return [id, typeof value === "number" ? value / 100 : null];
    })),
  });
  function closeDay(date: string) {
    const events = byDate.get(date) ?? [];
    for (const event of events) {
      const amount = cents(event.amount);
      if (event.kind === "payment") change(event.fromAccountId, -amount);
      const sign = event.kind === "income" || (event.kind === "bill" && accountTypes.get(event.accountId) === "credit") ? 1 : -1;
      change(event.accountId, sign * amount);
    }
    return snapshot(date, events);
  }
  const opening = snapshot(asOf, []);
  const today = byDate.has(asOf) ? closeDay(asOf) : null;
  const daily = Array.from({ length: days }, (_, i) => closeDay(addDays(asOf, i + 1)));
  return { opening, today, daily };
}

function projectionAccounts(db: Db, demo: boolean) {
  return db.prepare(`SELECT id, ${accountNameWithMask("accounts")} AS name, type, balance FROM accounts
    WHERE ${dataScope(demo)} AND (type='checking' OR (type='credit' AND (source<>'plaid' OR subtype='credit card')))
    ORDER BY name, id`).all() as Account[];
}

export function getCashFlow(db: Db) {
  const demo = isDemo(db);
  const scope = dataScope(demo);
  const latest = demo ? db.prepare(`SELECT MAX(date) AS date FROM transactions WHERE ${scope}`).get() as { date: string | null } : null;
  const asOf = validDate(latest?.date) ? latest.date : dateOf(new Date());
  const days = 90;
  const start = addDays(asOf, 1);
  const end = addDays(asOf, days);
  const accounts = projectionAccounts(db, demo);
  const accountById = new Map(accounts.map(account => [account.id, account]));
  const deposits = db.prepare(`SELECT account_id AS accountId, merchant_name AS name, date, -amount AS amount
    FROM transactions WHERE ${scope} AND category='Income' AND amount<0
      AND is_transfer=0 AND is_cc_payment=0 AND hidden_by_rule=0 AND is_returned=0 AND date>=? AND date<=?
      AND account_id IN (SELECT id FROM accounts WHERE ${scope} AND type='checking') ORDER BY date, id`)
    .all(addDays(asOf, -125), asOf) as Deposit[];
  const statements = (db.prepare(`SELECT card_account_id AS cardId, checking_account_id AS checkingId,
    due_date AS date, amount_cents AS amountCents FROM projection_statements`).all() as Statement[])
    .filter(row => accountById.get(row.cardId)?.type === "credit")
    .map(row => row.checkingId !== null && accountById.get(row.checkingId)?.type === "checking" ? row : { ...row, checkingId: null });
  const bills = getUpcomingBills(db, demo, start, addDays(end, 1));
  const events: Event[] = projectIncome(deposits, asOf, end);
  const excludedBills = new Map<number, { name: string; date: string }>();
  for (const bill of bills) {
    const { accountId } = bill;
    if (accountId !== null && accountById.has(accountId)) {
      events.push({ date: bill.date, kind: "bill", name: bill.merchantName, amount: bill.amount, accountId });
    } else if (!excludedBills.has(bill.id)) {
      excludedBills.set(bill.id, { name: bill.merchantName, date: bill.date });
    }
  }
  for (const row of statements) {
    if (row.checkingId !== null && row.date >= asOf && row.date <= end) {
      events.push({ date: row.date, kind: "payment", name: `${accountById.get(row.cardId)!.name} statement`,
        amount: row.amountCents / 100, accountId: row.cardId, fromAccountId: row.checkingId });
    }
  }
  return { demo, asOf, accounts, statements, excludedBills: [...excludedBills.values()], ...projectBalances(accounts, events, asOf, days) };
}

export type CashFlow = ReturnType<typeof getCashFlow>;

export function saveStatement(db: Db, { cardId, checkingId, date, amount }: Record<string, unknown>) {
  return db.transaction(() => {
    const accounts = projectionAccounts(db, isDemo(db));
    if (!accounts.some(account => account.id === cardId && account.type === "credit")) throw new ApiError("Select a credit card account.");
    if (date === null) {
      db.prepare("DELETE FROM projection_statements WHERE card_account_id=?").run(cardId);
      return;
    }
    if (!accounts.some(account => account.id === checkingId && account.type === "checking")) throw new ApiError("Select a checking account to pay from.");
    if (!validDate(date)) throw new ApiError("Enter a valid statement due date.");
    if (typeof amount !== "number" || !Number.isFinite(amount) || cents(amount) < 1 || amount > 100_000_000 ||
      cents(amount) / 100 !== amount) throw new ApiError("Enter a positive statement amount with no more than two decimal places.");
    db.prepare(`INSERT INTO projection_statements (card_account_id, checking_account_id, due_date, amount_cents) VALUES (?, ?, ?, ?)
      ON CONFLICT(card_account_id) DO UPDATE SET checking_account_id=excluded.checking_account_id, due_date=excluded.due_date,
      amount_cents=excluded.amount_cents`).run(cardId, checkingId, date, cents(amount));
  }).immediate();
}
