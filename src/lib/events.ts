import { ApiError, idOf } from "./api";
import { dataScope, isDemo, type Db } from "./db";

export type EventOption = { id: number; name: string; start_date: string | null; end_date: string | null };
type EventFields = EventOption & { notes: string | null; budget_amount: number | null };
export type EventTransaction = {
  id: number; date: string; merchant_name: string; description: string; category: string; amount: number;
};
type EventTotals = { grossSpend: number; reimbursements: number; netCost: number };
export type EventItem = EventFields & EventTotals & { transactionCount: number };
export type EventsReport = { demo: boolean; events: EventItem[] };
export type EventDetail = {
  demo: boolean; event: EventItem; transactions: EventTransaction[];
  categories: (EventTotals & { category: string })[];
};

const eventColumns = "e.id, e.name, e.start_date, e.end_date, e.notes, e.budget_amount";
const transactionColumns = "t.id, t.date, t.merchant_name, t.description, t.category, t.amount";
const gross = "COALESCE(SUM(CASE WHEN t.amount > 0 THEN ROUND(t.amount * 100) ELSE 0 END), 0)";
const credits = "COALESCE(SUM(CASE WHEN t.amount < 0 THEN ROUND(-t.amount * 100) ELSE 0 END), 0)";
const totals = `${gross} / 100 AS grossSpend, ${credits} / 100 AS reimbursements, (${gross} - ${credits}) / 100 AS netCost`;

function scopeOf(db: Db, expectedDemo?: unknown) {
  const demo = isDemo(db);
  if (expectedDemo !== undefined && typeof expectedDemo !== "boolean") throw new ApiError("Demo must be true or false.");
  if (expectedDemo !== undefined && expectedDemo !== demo) throw new ApiError("The data source changed. Refresh and try again.", 409);
  return demo;
}

function requireEvent(db: Db, id: number, demo: boolean) {
  const event = db.prepare(`SELECT ${eventColumns} FROM events e WHERE e.id=? AND e.${dataScope(demo)}`).get(id) as EventFields | undefined;
  if (!event) throw new ApiError("Event not found.", 404);
  return event;
}

function summaries(db: Db, demo: boolean, id?: number) {
  const scope = dataScope(demo);
  return db.prepare(`SELECT ${eventColumns}, COUNT(t.id) AS transactionCount, ${totals}
    FROM events e LEFT JOIN event_transactions et ON et.event_id=e.id
    LEFT JOIN transactions t ON t.id=et.transaction_id AND t.${scope}
    WHERE e.${scope} ${id === undefined ? "" : "AND e.id=?"}
    GROUP BY e.id ORDER BY COALESCE(e.start_date, e.end_date) DESC, e.id DESC`)
    .all(...(id === undefined ? [] : [id])) as EventItem[];
}

export function listEvents(db: Db): EventsReport {
  const demo = isDemo(db);
  return { demo, events: summaries(db, demo) };
}

export function eventDetail(db: Db, id: number): EventDetail {
  const demo = isDemo(db);
  const [event] = summaries(db, demo, id);
  if (!event) throw new ApiError("Event not found.", 404);
  const from = `FROM event_transactions et JOIN transactions t ON t.id=et.transaction_id WHERE et.event_id=? AND t.${dataScope(demo)}`;
  const transactions = db.prepare(`SELECT ${transactionColumns} ${from} ORDER BY t.date DESC, t.id DESC`).all(id) as EventTransaction[];
  const categories = db.prepare(`SELECT t.category, ${totals} ${from} GROUP BY t.category ORDER BY grossSpend DESC, t.category`)
    .all(id) as EventDetail["categories"];
  return { demo, event, transactions, categories };
}

const defaults = { start_date: null, end_date: null, notes: null, budget_amount: null };
const fields = new Set(["name", ...Object.keys(defaults)]);

function dateOf(value: unknown, label: string) {
  if (value === null) return null;
  if (typeof value === "string" && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + "T00:00:00Z");
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
  }
  throw new ApiError(`${label} must be a valid YYYY-MM-DD date.`);
}

function eventFields(body: Record<string, unknown>, existing?: EventFields) {
  const keys = Object.keys(body).filter(key => key !== "demo");
  if (!keys.length || keys.some(key => !fields.has(key))) throw new ApiError("Provide valid event fields.");
  const { name, start_date, end_date, notes, budget_amount } = { ...defaults, ...existing, ...body };
  if (typeof name !== "string" || !name.trim()) throw new ApiError("An event name is required.");
  if (notes !== null && typeof notes !== "string") throw new ApiError("Notes must be text.");
  const start = dateOf(start_date, "Start date");
  const end = dateOf(end_date, "End date");
  if (start && end && start > end) throw new ApiError("End date must be on or after the start date.");
  if (budget_amount !== null && (typeof budget_amount !== "number" || budget_amount <= 0 ||
      !Number.isSafeInteger(Math.round(budget_amount * 100)) || Math.round(budget_amount * 100) / 100 !== budget_amount)) {
    throw new ApiError("Budget must be a positive dollar amount with up to two decimal places.");
  }
  return { name: name.trim(), start_date: start, end_date: end, notes: notes?.trim() || null, budget_amount };
}

export function createEvent(db: Db, body: Record<string, unknown>) {
  return db.transaction(() => {
    const source = scopeOf(db, body.demo) ? "demo" : "real";
    const result = db.prepare(`INSERT INTO events (source, name, start_date, end_date, notes, budget_amount)
      VALUES (@source, @name, @start_date, @end_date, @notes, @budget_amount)`).run({ ...eventFields(body), source });
    return { id: Number(result.lastInsertRowid) };
  }).immediate();
}

export function updateEvent(db: Db, id: number, body: Record<string, unknown>) {
  return db.transaction(() => {
    const existing = requireEvent(db, id, scopeOf(db, body.demo));
    db.prepare(`UPDATE events SET name=@name, start_date=@start_date, end_date=@end_date,
      notes=@notes, budget_amount=@budget_amount WHERE id=@id`).run({ ...eventFields(body, existing), id });
    return { id };
  }).immediate();
}

export function deleteEvent(db: Db, id: number) {
  if (!db.prepare(`DELETE FROM events WHERE id=? AND ${dataScope(isDemo(db))}`).run(id).changes) {
    throw new ApiError("Event not found.", 404);
  }
  return { deleted: true };
}

function shiftDate(date: string, days: number) {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.getUTCFullYear() > 9999 ? "9999-12-31" : value.toISOString().slice(0, 10);
}

export function eventCandidates(db: Db, id: number, params: URLSearchParams) {
  const demo = isDemo(db);
  const event = requireEvent(db, id, demo);
  const start = event.start_date ?? event.end_date;
  const end = event.end_date ?? event.start_date;
  const conditions = [`t.${dataScope(demo)}`, "NOT EXISTS (SELECT 1 FROM event_transactions et WHERE et.transaction_id=t.id)"];
  const values: (number | string)[] = [];
  if (start && end && params.get("allDates") !== "true") {
    conditions.push("t.date BETWEEN ? AND ?");
    values.push(shiftDate(start, -5), shiftDate(end, 5));
  }
  const search = params.get("search")?.trim();
  if (search) {
    conditions.push(`instr(lower(t.merchant_name || ' ' || COALESCE(t.original_merchant_name, '') || ' ' || t.description || ' ' || t.category), lower(?)) > 0`);
    values.push(search);
  }
  const page = idOf(params.get("page") ?? "1");
  if (!Number.isSafeInteger((page - 1) * 50)) throw new ApiError("Invalid page.");
  const rows = db.prepare(`SELECT ${transactionColumns} FROM transactions t WHERE ${conditions.join(" AND ")}
    ORDER BY t.date DESC, t.id DESC LIMIT 51 OFFSET ?`).all(...values, (page - 1) * 50) as EventTransaction[];
  return { transactions: rows.slice(0, 50), hasNext: rows.length > 50 };
}

export type EventCandidates = ReturnType<typeof eventCandidates>;

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function changeEventTransactions(db: Db, eventId: number, body: Record<string, unknown>) {
  const { action, ids } = body;
  if ((action !== "attach" && action !== "remove") || !Array.isArray(ids) || !ids.length || !ids.every(validId)) {
    throw new ApiError("Select transactions to add or remove.");
  }
  return db.transaction(() => {
    const demo = scopeOf(db, body.demo);
    requireEvent(db, eventId, demo);
    const lookup = db.prepare(`SELECT et.event_id FROM transactions t
      LEFT JOIN event_transactions et ON et.transaction_id=t.id WHERE t.id=? AND t.${dataScope(demo)}`);
    const attach = db.prepare("INSERT OR IGNORE INTO event_transactions (transaction_id, event_id) VALUES (?, ?)");
    const remove = db.prepare("DELETE FROM event_transactions WHERE transaction_id=? AND event_id=?");
    for (const id of new Set(ids)) {
      const row = lookup.get(id) as { event_id: number | null } | undefined;
      if (!row) throw new ApiError("Transaction not found.", 404);
      if (action === "attach") {
        if (row.event_id !== null && row.event_id !== eventId) throw new ApiError("A selected transaction already belongs to another event.", 409);
        attach.run(id, eventId);
      } else {
        remove.run(id, eventId);
      }
    }
    return { updated: true };
  }).immediate();
}

export function assignTransactionEvent(db: Db, id: number, body: Record<string, unknown>) {
  const { event_id } = body;
  if (event_id !== null && !validId(event_id)) throw new ApiError("Select a valid event or no event.");
  return db.transaction(() => {
    const demo = scopeOf(db, body.demo);
    if (!db.prepare(`SELECT 1 FROM transactions WHERE id=? AND ${dataScope(demo)}`).get(id)) {
      throw new ApiError("Transaction not found.", 404);
    }
    if (event_id === null) db.prepare("DELETE FROM event_transactions WHERE transaction_id=?").run(id);
    else {
      requireEvent(db, event_id, demo);
      db.prepare(`INSERT INTO event_transactions (transaction_id, event_id) VALUES (?, ?)
        ON CONFLICT(transaction_id) DO UPDATE SET event_id=excluded.event_id`).run(id, event_id);
    }
    return { event_id };
  }).immediate();
}
