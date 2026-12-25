import { ApiError, idOf } from "./api";
import { accountName, dataScope, isDemo, type Db } from "./db";

export const assetClasses = ["Equities", "ETFs", "Mutual Funds", "Fixed Income", "Cash", "Crypto", "Other"] as const;
export type AssetClass = typeof assetClasses[number];

const plaidTypes: Record<string, AssetClass> = {
  equity: "Equities", etf: "ETFs", "mutual fund": "Mutual Funds", "fixed income": "Fixed Income",
  cash: "Cash", cryptocurrency: "Crypto",
};

export function assetClass(type: string | null, isCashEquivalent: boolean): AssetClass {
  return isCashEquivalent ? "Cash" : plaidTypes[type?.toLowerCase() ?? ""] ?? "Other";
}

type Position = {
  accountId: number; securityId: number; ticker: string | null; name: string; type: string | null; cash: number;
  quantity: number; price: number; value: number; costBasis: number | null;
};

export type Holding = {
  key: string; ticker: string | null; name: string; assetClass: AssetClass; accounts: string[];
  quantity: number; price: number; value: number; percent: number; costBasis: number | null; gain: number | null;
};

export type Allocation = { name: string; value: number; percent: number };

const money = (value: number) => Math.round(value * 100) / 100;
const sum = <T>(rows: T[], amount: (row: T) => number) => rows.reduce((total, row) => total + amount(row), 0);
// Short or negative positions have no share of the portfolio.
const share = (value: number, total: number) => total > 0 && value > 0 ? value / total * 100 : 0;

function allocate<K>(positions: Position[], keyOf: (position: Position) => K, nameOf: (key: K) => string): Allocation[] {
  const totals = new Map<K, number>();
  for (const position of positions) {
    if (position.value > 0) totals.set(keyOf(position), (totals.get(keyOf(position)) ?? 0) + position.value);
  }
  const total = sum([...totals.values()], value => value);
  return [...totals].map(([key, value]) => ({ name: nameOf(key), value: money(value), percent: share(value, total) }))
    .sort((a, b) => b.value - a.value);
}

type AccountRow = {
  id: number; name: string; institution: string; mask: string | null; balance: number | null;
  plaidProduct: string | null; plaidStatus: string | null; plaidErrorCode: string | null; lastSyncedAt: string | null;
};

function distinctNames(rows: AccountRow[]) {
  const repeated = (values: string[], value: string) => values.indexOf(value) !== values.lastIndexOf(value);
  const names = rows.map(row => row.name);
  const labels = rows.map(row => repeated(names, row.name)
    ? `${row.name} (${row.mask ? `•••• ${row.mask}` : row.institution})` : row.name);
  return rows.map((row, i) => ({
    id: row.id, institution: row.institution, balance: row.balance,
    name: repeated(labels, labels[i]) ? `${labels[i]} #${row.id}` : labels[i],
    plaidProduct: row.plaidProduct, plaidStatus: row.plaidStatus, plaidErrorCode: row.plaidErrorCode, lastSyncedAt: row.lastSyncedAt,
  }));
}

export function investments(db: Db, requestedAccount: string | null) {
  const demo = isDemo(db);
  const found = db.prepare(`SELECT accounts.id, ${accountName("accounts")} AS name, accounts.institution, accounts.mask, accounts.balance,
    plaid_items.product AS plaidProduct, plaid_items.status AS plaidStatus,
    plaid_items.last_error_code AS plaidErrorCode, plaid_items.last_synced_at AS lastSyncedAt
    FROM accounts LEFT JOIN plaid_items ON accounts.plaid_item_id = plaid_items.item_id
    WHERE ${dataScope(demo)} AND (accounts.type='investment' OR accounts.id IN (SELECT account_id FROM holdings))
    ORDER BY name, accounts.id`).all() as AccountRow[];
  const rows = distinctNames(found);
  const accountId = requestedAccount === null ? null : idOf(requestedAccount);
  if (accountId !== null && !rows.some(row => row.id === accountId)) throw new ApiError("Investment account not found.", 404);

  const all = db.prepare(`SELECT h.account_id AS accountId, s.id AS securityId, s.ticker, s.name, s.type,
    s.is_cash_equivalent AS cash, h.quantity, h.price, h.value, h.cost_basis AS costBasis
    FROM holdings h JOIN securities s ON s.id=h.security_id
    WHERE h.account_id IN (SELECT value FROM json_each(?)) ORDER BY h.id`)
    .all(JSON.stringify(rows.map(row => row.id))) as Position[];
  const accounts = rows.map(row => {
    const positions = all.filter(position => position.accountId === row.id);
    return { ...row, holdingsCount: positions.length, holdingsValue: money(sum(positions, position => position.value)) };
  });
  const positions = accountId === null ? all : all.filter(position => position.accountId === accountId);
  const names = new Map(rows.map(row => [row.id, row.name]));
  const classOf = (position: Position) => assetClass(position.type, Boolean(position.cash));
  const positiveTotal = sum(positions, position => Math.max(0, position.value));

  const groups = new Map<string, Position[]>();
  for (const position of positions) {
    // Unrelated securities can share a ticker, and institutions can report one security under separate IDs.
    const ticker = position.ticker?.trim();
    const key = ticker ? JSON.stringify([ticker, classOf(position), position.name.trim()]).toUpperCase() : `security:${position.securityId}`;
    const group = groups.get(key);
    if (group) group.push(position);
    else groups.set(key, [position]);
  }
  const holdings: Holding[] = [...groups].map(([key, lots]) => {
    const [first] = lots;
    const value = money(sum(lots, lot => lot.value));
    const quantity = sum(lots, lot => lot.quantity);
    const costBasis = lots.some(lot => lot.costBasis === null) ? null : money(sum(lots, lot => lot.costBasis!));
    return {
      key, ticker: first.ticker, name: first.name, assetClass: classOf(first),
      accounts: [...new Set(lots.map(lot => lot.accountId))].map(id => names.get(id)!),
      quantity, price: lots.length > 1 && quantity > 0 ? value / quantity : first.price, value,
      percent: share(value, positiveTotal), costBasis, gain: costBasis === null ? null : money(value - costBasis),
    };
  }).sort((a, b) => b.value - a.value);

  const withBasis = positions.filter(position => position.costBasis !== null);
  const basisValue = money(sum(withBasis, position => position.value));
  const costBasis = money(sum(withBasis, position => position.costBasis!));
  const top = (count: number) => Math.min(100, sum(holdings.slice(0, count), holding => holding.percent));
  return {
    demo, accountId, accounts,
    totalValue: money(sum(positions, position => position.value)),
    gains: withBasis.length ? { unrealized: money(basisValue - costBasis), costBasis, coveredValue: basisValue } : null,
    allocation: {
      assetClass: allocate(positions, classOf, name => name),
      account: allocate(positions, position => position.accountId, id => names.get(id)!),
    },
    concentration: { top1: top(1), top3: top(3), top5: top(5), top10: top(10) },
    holdings,
  };
}

export type Investments = ReturnType<typeof investments>;
