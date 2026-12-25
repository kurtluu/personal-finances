import { ApiError, monthOf } from "./api";
import { isAIUsageCharge } from "./categories";
import { accountNameWithMask, dataScope, isDemo, visibleSpending, type Db } from "./db";
import { normalizeMerchantName } from "./merchants";

const day = 86_400_000;
const cadences = {
  weekly: { days: 7, tolerance: 2, months: 0, perYear: 52 },
  biweekly: { days: 14, tolerance: 3, months: 0, perYear: 26 },
  monthly: { days: 30, tolerance: 4, months: 1, perYear: 12 },
  quarterly: { days: 91, tolerance: 8, months: 3, perYear: 4 },
  annual: { days: 365, tolerance: 14, months: 12, perYear: 1 },
} as const;
const cadenceNames = Object.keys(cadences) as Cadence[];
const kinds = ["subscription", "bill"] as const;
const statuses = ["active", "paused", "canceled", "ignored"] as const;
type Cadence = keyof typeof cadences;
type Source = "demo" | "real";
type Schedule = {
  id: number; merchantName: string; category: string; kind: typeof kinds[number]; cadence: Cadence;
  amount: number; previousAmount: number | null; lastChargedDate: string | null; nextRenewalDate: string;
  status: typeof statuses[number]; isVariable: number; isManual: number; userEdited: number;
  accountId: number | null; notes: string | null;
  renewalAnchorDay: number | null;
};

const toDate = (value: string) => new Date(`${value}T00:00:00Z`);
const dateString = (value: Date) => value.toISOString().split("T")[0];
const addDays = (value: string, days: number) => dateString(new Date(toDate(value).getTime() + day * days));
const monthIndex = (value: string) => Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7));
const money = (value: number) => Math.round(value * 100) / 100;

function daysInMonth(date: Date) {
  const monthEnd = new Date(date.getTime());
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  return monthEnd.getUTCDate();
}

function validDate(value: string) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = toDate(value);
  return Number.isFinite(parsed.getTime()) && dateString(parsed) === value;
}

export function advanceRenewal(anchor: string, cadence: Cadence, count = 1, anchorDay: number | null = null) {
  const interval = cadences[cadence];
  if (!interval.months) return addDays(anchor, interval.days * count);
  const date = toDate(anchor);
  const targetDay = anchorDay ?? date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + interval.months * count, 1);
  date.setUTCDate(Math.min(targetDay, daysInMonth(date)));
  return dateString(date);
}

function matchMonthlyBillingDate(dates: string[]) {
  const maxDay = dates.reduce((max, date) => Math.max(max, toDate(date).getUTCDate()), 0);
  let best: { date: string; anchorDay: number; shifts: number } | null = null;
  for (const firstMonth of [-1, 0, 1]) {
    for (let anchorDay = 1; anchorDay <= 31; anchorDay++) {
      let shifts = 0;
      if (dates.every((date, index) => {
        const expected = advanceRenewal(dates[0], "monthly", firstMonth + index, anchorDay);
        if (date === expected) return true;
        shifts++;
        const weekday = toDate(expected).getUTCDay();
        return (weekday === 6 && (date === addDays(expected, -1) || date === addDays(expected, 2))) ||
          (weekday === 0 && (date === addDays(expected, -2) || date === addDays(expected, 1)));
      }) && (!best || shifts < best.shifts ||
        (shifts === best.shifts && anchorDay <= maxDay && anchorDay > best.anchorDay))) {
        const date = advanceRenewal(dates[0], "monthly", firstMonth + dates.length - 1, anchorDay);
        best = { date, anchorDay, shifts };
      }
    }
  }
  return best?.shifts ? best : null;
}

function inferSchedule(dates: string[], allowWeekendShifts: boolean) {
  const ordered: string[] = [];
  const shortestCadence = cadences.weekly.days - cadences.weekly.tolerance;
  for (const date of [...new Set(dates.filter(validDate))].sort()) {
    const previous = ordered.at(-1);
    if (previous && (toDate(date).getTime() - toDate(previous).getTime()) / day < shortestCadence) {
      ordered[ordered.length - 1] = date;
    } else {
      ordered.push(date);
    }
  }
  const intervals = ordered.slice(1).map((date, index) => (toDate(date).getTime() - toDate(ordered[index]).getTime()) / day);
  if (!intervals.length) return null;
  const sorted = [...intervals].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
  const cadence = cadenceNames.find(cadence => {
    const { days, tolerance } = cadences[cadence];
    const matches = (gap: number) => Math.abs(gap - days) <= tolerance;
    return matches(median) && matches(intervals[intervals.length - 1]) &&
      intervals.filter(matches).length > intervals.length / 2;
  });
  const billingDate = allowWeekendShifts && (!cadence || cadence === "monthly") ? matchMonthlyBillingDate(ordered) : null;
  if (billingDate) return { cadence: "monthly" as const, billingDate };
  return cadence ? { cadence, billingDate: null } : null;
}

export function inferCadence(dates: string[], { allowWeekendShifts = false } = {}): Cadence | null {
  return inferSchedule(dates, allowWeekendShifts)?.cadence ?? null;
}

export function priceHike(amount: number, previousAmount: number | null, isVariable: boolean) {
  const increase = previousAmount && previousAmount > 0 ? money(amount - previousAmount) : 0;
  const ratio = previousAmount && previousAmount > 0 ? increase / previousAmount : 0;
  const hasPriceHike = !isVariable && increase >= 1 && ratio >= 0.05;
  return { hasPriceHike, priceHikeAmount: hasPriceHike ? increase : 0, priceHikePct: hasPriceHike ? money(ratio * 100) : 0 };
}

type Charge = { merchantName: string; merchantDescriptor: string; description: string; date: string; category: string; amount: number; accountId: number; isRecurring: number };
const subscriptionCategories = new Set(["Subscriptions", "Education", "AI"]);
const billCategories = new Set(["Bills", "Utilities", "Memberships"]);
const merchantKey = (name: string) => name.replace(/[A-Z]/g, char => char.toLowerCase());
const sourceOf = (db: Db): Source => isDemo(db) ? "demo" : "real";

export function detectRecurringSchedules(db: Db, sourceOverride?: Source) {
  return db.transaction(() => {
    const source = sourceOverride ?? sourceOf(db);
    const charges = db.prepare(`SELECT merchant_name AS merchantName, COALESCE(original_merchant_name, merchant_name) AS merchantDescriptor,
      description, date, category, amount,
      account_id AS accountId, (is_recurring = 1 AND category = original_category) AS isRecurring
      FROM transactions WHERE ${dataScope(source === "demo")} AND ${visibleSpending} AND amount > 0
      ORDER BY date, id`).all() as Charge[];
    const groups = new Map<string, Map<string, Map<string, Charge>>>();
    for (const charge of charges) {
      if (!validDate(charge.date) ||
        (charge.category === "AI" && isAIUsageCharge(charge.merchantDescriptor, charge.description)) ||
        !(subscriptionCategories.has(charge.category) || billCategories.has(charge.category) || charge.isRecurring)) continue;
      charge.merchantName = normalizeMerchantName(charge.merchantName.trim());
      if (!charge.merchantName) continue;
      const key = merchantKey(charge.merchantName);
      const byCategory = groups.get(key) ?? new Map<string, Map<string, Charge>>();
      const byDate = byCategory.get(charge.category) ?? new Map<string, Charge>();
      byDate.set(charge.date, charge);
      byCategory.set(charge.category, byDate);
      groups.set(key, byCategory);
    }
    const find = db.prepare(`SELECT id FROM recurring_schedules WHERE source=?
      AND COALESCE(detected_merchant_name, merchant_name) COLLATE NOCASE = ?
      ORDER BY detected_merchant_name IS NULL, id LIMIT 1`);
    const insert = db.prepare(`INSERT INTO recurring_schedules (
      source, merchant_name, detected_merchant_name, category, kind, cadence, amount, previous_amount, last_charged_date,
      next_renewal_date, renewal_anchor_day, is_variable, account_id
    ) VALUES (@source, @merchantName, @merchantName, @category, @kind, @cadence, @amount, @previousAmount, @date,
      @nextRenewalDate, @renewalAnchorDay, @isVariable, @accountId)
    ON CONFLICT(source, merchant_name) DO NOTHING`);
    const update = db.prepare(`UPDATE recurring_schedules SET
      detected_merchant_name=COALESCE(detected_merchant_name, @merchantName), category=@category, kind=@kind, cadence=@cadence,
      amount=@amount, previous_amount=@previousAmount, last_charged_date=@date,
      next_renewal_date=@nextRenewalDate, renewal_anchor_day=@renewalAnchorDay,
      is_variable=@isVariable, account_id=@accountId, updated_at=CURRENT_TIMESTAMP
    WHERE id=@id AND user_edited=0 AND is_manual=0 AND status='active'`);
    const detected: string[] = [];
    for (const byCategory of groups.values()) {
      let candidate: { eligible: Charge[]; latest: Charge; schedule: NonNullable<ReturnType<typeof inferSchedule>> } | undefined;
      for (const byDate of byCategory.values()) {
        const eligible = [...byDate.values()];
        const latest = eligible[eligible.length - 1];
        if (candidate && latest.date <= candidate.latest.date) continue;
        const schedule = inferSchedule([...byDate.keys()], true);
        if (schedule) candidate = { eligible, latest, schedule };
      }
      if (!candidate) continue;
      const { eligible, latest, schedule: { cadence, billingDate } } = candidate;
      const kind = subscriptionCategories.has(latest.category) ? "subscription" : "bill";
      const previousAmount = eligible[eligible.length - 2].amount;
      const isVariable = Number(kind === "bill" && eligible.some(charge => money(charge.amount) !== money(latest.amount)));
      const latestDate = toDate(latest.date);
      const latestDay = latestDate.getUTCDate();
      const renewalAnchorDay = billingDate?.anchorDay ?? (!cadences[cadence].months ? null : latestDay === daysInMonth(latestDate)
        ? eligible.reduce((max, charge) => Math.max(max, toDate(charge.date).getUTCDate()), latestDay)
        : latestDay);
      const nextRenewalDate = advanceRenewal(billingDate?.date ?? latest.date, cadence, 1, renewalAnchorDay);
      if (!validDate(nextRenewalDate)) continue;
      const values = { ...latest, source, kind, cadence, previousAmount, isVariable, nextRenewalDate, renewalAnchorDay };
      const existing = find.get(source, latest.merchantName) as { id: number } | undefined;
      if (existing) update.run({ ...values, id: existing.id });
      else insert.run(values);
      detected.push(latest.merchantName);
    }
    db.prepare(`DELETE FROM recurring_schedules WHERE source=? AND user_edited=0 AND is_manual=0 AND status='active'
      AND COALESCE(detected_merchant_name, merchant_name) COLLATE NOCASE NOT IN (SELECT value FROM json_each(?))`)
      .run(source, JSON.stringify(detected));
    return { detectedCount: detected.length };
  }).immediate();
}

const scheduleFields = `id, merchant_name AS merchantName, category, kind, cadence, amount,
  previous_amount AS previousAmount, last_charged_date AS lastChargedDate, next_renewal_date AS nextRenewalDate,
  status, is_variable AS isVariable, is_manual AS isManual, user_edited AS userEdited, account_id AS accountId, notes,
  renewal_anchor_day AS renewalAnchorDay`;

function listSchedules(db: Db, source: Source) {
  return db.prepare(`SELECT ${scheduleFields} FROM recurring_schedules WHERE source=? ORDER BY merchant_name, id`)
    .all(source) as Schedule[];
}

function present(row: Schedule, today?: string) {
  const { isVariable, isManual, userEdited, renewalAnchorDay, ...schedule } = row;
  const start = today && row.status === "active" ? firstOccurrence(schedule, today, renewalAnchorDay).date : row.nextRenewalDate;
  return { ...schedule, nextRenewalDate: start, isVariable: Boolean(isVariable), isManual: Boolean(isManual),
    userEdited: Boolean(userEdited), ...priceHike(row.amount, row.previousAmount, Boolean(isVariable)) };
}

function firstOccurrence(row: Pick<Schedule, "nextRenewalDate" | "cadence">, start: string, anchorDay: number | null) {
  const anchor = row.nextRenewalDate;
  const { days, months } = cadences[row.cadence];
  let count = Math.max(0, months ? Math.floor((monthIndex(start) - monthIndex(anchor)) / months)
    : Math.floor((toDate(start).getTime() - toDate(anchor).getTime()) / day / days));
  let date = count === 0 ? anchor : advanceRenewal(anchor, row.cadence, count, anchorDay);
  if (date < start) date = advanceRenewal(anchor, row.cadence, ++count, anchorDay);
  return { date, count, anchor, anchorDay };
}

function project(schedules: Schedule[], start: string, end: string, includeLastCharge = false) {
  return schedules.flatMap(row => {
    if (row.status !== "active") return [];
    const occurrence = firstOccurrence(row, start, row.renewalAnchorDay);
    const { anchor, anchorDay } = occurrence;
    let { date, count } = occurrence;
    const events = [];
    const { id, merchantName, category, kind, cadence, amount, accountId, lastChargedDate, nextRenewalDate } = row;
    const { hasPriceHike } = priceHike(amount, row.previousAmount, Boolean(row.isVariable));
    if (includeLastCharge && lastChargedDate && lastChargedDate >= start && lastChargedDate < end &&
      (anchorDay !== null || advanceRenewal(lastChargedDate, cadence) === nextRenewalDate)) {
      events.push({ id, date: lastChargedDate, merchantName, category, kind, cadence, amount, hasPriceHike, accountId });
    }
    while (!date.startsWith("+") && (end.startsWith("+") || date < end)) {
      events.push({ id, date, merchantName, category, kind, cadence, amount, hasPriceHike, accountId });
      date = advanceRenewal(anchor, cadence, ++count, anchorDay);
    }
    return events;
  }).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
}

function summarize(rows: Schedule[], today: string) {
  const active = rows.filter(row => row.status === "active");
  const upcoming = project(active, today, addDays(today, 30));
  return {
    activeCount: active.length,
    canceledCount: rows.filter(row => row.status === "canceled").length,
    pausedCount: rows.filter(row => row.status === "paused").length,
    monthlyRunRate: money(active.reduce((sum, row) => sum + row.amount * cadences[row.cadence].perYear / 12, 0)),
    upcoming30dTotal: money(upcoming.reduce((sum, event) => sum + event.amount, 0)),
    upcoming30dCount: upcoming.length,
    priceHikeCount: active.filter(row => priceHike(row.amount, row.previousAmount, Boolean(row.isVariable)).hasPriceHike).length,
  };
}

function latestChargeDate(db: Db, source: Source) {
  const { date } = db.prepare(`SELECT MAX(date) AS date FROM transactions WHERE ${dataScope(source === "demo")}`)
    .get() as { date: string | null };
  return date && validDate(date) ? date : null;
}

export function getRecurringSummary(db: Db, demo = isDemo(db)) {
  const source = demo ? "demo" : "real";
  const today = (demo && latestChargeDate(db, source)) || dateString(new Date());
  return summarize(listSchedules(db, source), today);
}

export function getUpcomingBills(db: Db, demo: boolean, start: string, end: string) {
  return project(listSchedules(db, demo ? "demo" : "real"), start, end);
}

export function getRecurringData(db: Db, requestedMonth: string | null = null) {
  const source = sourceOf(db);
  const today = (source === "demo" && latestChargeDate(db, source)) || dateString(new Date());
  const month = requestedMonth === null ? today.slice(0, 7) : monthOf(requestedMonth);
  const start = `${month}-01`;
  const rows = listSchedules(db, source);
  const accounts = db.prepare(`SELECT id, ${accountNameWithMask("accounts")} AS name, type FROM accounts
    WHERE ${dataScope(source === "demo")} ORDER BY name, id`).all() as { id: number; name: string; type: string }[];
  return {
    demo: source === "demo", asOf: today, accounts, schedules: rows.map(row => present(row, today)),
    summary: summarize(rows, today),
    calendar: { month, events: project(rows, start, advanceRenewal(start, "monthly"), true) },
  };
}

function selectValue<T extends string>(value: unknown, options: readonly T[], name: string): T {
  const option = options.find(option => option === value);
  if (!option) throw new ApiError(`Invalid ${name}.`);
  return option;
}

function requiredText(value: unknown, name: string, maxLength = 160) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maxLength) throw new ApiError(`Enter ${name} (1–${maxLength} characters).`);
  return text;
}

function fromInput(db: Db, source: Source, input: Record<string, unknown>, current?: Schedule) {
  const field = (name: keyof Schedule, fallback?: unknown) => Object.hasOwn(input, name) ? input[name] : current ? current[name] : fallback;
  const merchantName = normalizeMerchantName(requiredText(field("merchantName"), "a merchant name"));
  const category = requiredText(field("category", "Subscriptions"), "a category");
  const kind = selectValue(field("kind", "subscription"), kinds, "kind");
  const cadence = selectValue(field("cadence"), cadenceNames, "cadence");
  const status = selectValue(field("status", "active"), statuses, "status");
  const amount = field("amount");
  if (typeof amount !== "number" || !Number.isFinite(amount) || !Number.isSafeInteger(Math.round(amount * 100)) || money(amount) <= 0) {
    throw new ApiError("Amount must be a positive number.");
  }
  const nextRenewalDate = field("nextRenewalDate");
  if (typeof nextRenewalDate !== "string" || !validDate(nextRenewalDate)) throw new ApiError("Renewal date must be a valid YYYY-MM-DD date.");
  const isVariable = field("isVariable", 0);
  if (isVariable !== true && isVariable !== false && isVariable !== 0 && isVariable !== 1) throw new ApiError("isVariable must be true or false.");
  const accountId = field("accountId", null);
  if (accountId !== null && (typeof accountId !== "number" || !Number.isSafeInteger(accountId) || accountId <= 0 ||
    !db.prepare(`SELECT 1 FROM accounts WHERE id=? AND ${dataScope(source === "demo")}`).get(accountId))) {
    throw new ApiError("Select a valid account.");
  }
  const notes = field("notes", null);
  if (notes !== null && (typeof notes !== "string" || notes.length > 2000)) throw new ApiError("Notes must be at most 2,000 characters.");
  if (db.prepare(`SELECT id FROM recurring_schedules WHERE source=? AND id<>?
    AND (merchant_name=? OR detected_merchant_name=?)`).get(source, current?.id ?? 0, merchantName, merchantName)) {
    throw new ApiError("A schedule already exists for this merchant.", 409);
  }
  return { source, merchantName, category, kind, cadence, status, amount: money(amount), nextRenewalDate,
    isVariable: Number(isVariable), accountId, notes: notes?.trim() || null };
}

export function createRecurringSchedule(db: Db, input: Record<string, unknown>) {
  return db.transaction(() => {
    const values = fromInput(db, sourceOf(db), input);
    const row = db.prepare(`INSERT INTO recurring_schedules (source, merchant_name, category, kind, cadence,
      status, amount, next_renewal_date, is_variable, account_id, notes, is_manual)
      VALUES (@source, @merchantName, @category, @kind, @cadence, @status, @amount, @nextRenewalDate,
        @isVariable, @accountId, @notes, 1) RETURNING ${scheduleFields}`).get(values) as Schedule;
    return present(row);
  }).immediate();
}

export function updateRecurringSchedule(db: Db, id: number, input: Record<string, unknown>) {
  return db.transaction(() => {
    const source = sourceOf(db);
    const current = db.prepare(`SELECT ${scheduleFields} FROM recurring_schedules WHERE source=? AND id=?`).get(source, id) as Schedule | undefined;
    if (!current) throw new ApiError("Recurring schedule not found.", 404);
    const values = fromInput(db, source, input, current);
    const row = db.prepare(`UPDATE recurring_schedules SET
      detected_merchant_name=CASE WHEN is_manual=0 THEN COALESCE(detected_merchant_name, merchant_name) END,
      renewal_anchor_day=CASE WHEN cadence=@cadence AND next_renewal_date=@nextRenewalDate THEN renewal_anchor_day END,
      merchant_name=@merchantName, category=@category, kind=@kind,
      cadence=@cadence, status=@status, amount=@amount, next_renewal_date=@nextRenewalDate, is_variable=@isVariable,
      account_id=@accountId, notes=@notes, user_edited=1, updated_at=CURRENT_TIMESTAMP
      WHERE source=@source AND id=@id RETURNING ${scheduleFields}`).get({ ...values, id }) as Schedule;
    return present(row);
  }).immediate();
}

export function deleteRecurringSchedule(db: Db, id: number) {
  return db.transaction(() => {
    if (!db.prepare("DELETE FROM recurring_schedules WHERE source=? AND id=?").run(sourceOf(db), id).changes) {
      throw new ApiError("Recurring schedule not found.", 404);
    }
    return { deleted: true };
  }).immediate();
}
