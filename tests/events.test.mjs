import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { after, test } from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
let plaidPage;
const plaid = {
  ...require("plaid"),
  PlaidApi: class {
    async accountsGet({ access_token }) {
      assert.equal(access_token, "test-token");
      return { data: { accounts: [{ account_id: "event-account", name: "Checking", type: "depository",
        subtype: "checking", mask: null, balances: { current: 100, available: 100, limit: null } }] } };
    }
    async transactionsSync({ access_token }) {
      assert.equal(access_token, "test-token");
      return { data: plaidPage };
    }
  },
};
const modules = new Map();
function load(path) {
  if (modules.has(path)) return modules.get(path);
  const exports = {};
  modules.set(path, exports);
  const source = readFileSync(new URL(`../src/${path}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  new Function("require", "exports", outputText)(id => id.startsWith("./") ? load(posix.join(posix.dirname(path), id)) :
    id.startsWith("@/") ? load(id.slice(2)) : id === "plaid" ? plaid : require(id), exports);
  return exports;
}

const dir = mkdtempSync(join(tmpdir(), "personal-finances-events-"));
process.env.FINANCES_DB_PATH = join(dir, "events.db");
const { getDb } = load("lib/db");
const { encryptSecret } = load("lib/crypto");
const { eventOptionLabel } = load("lib/event-dates");
const { syncWithPlaid } = load("lib/plaid");
const { resetDemo } = load("lib/sync");
const routes = {
  events: load("app/api/events/route"),
  event: load("app/api/events/[id]/route"),
  picker: load("app/api/events/[id]/transactions/route"),
  assignment: load("app/api/transactions/[id]/event/route"),
  activity: load("app/api/transactions/route"),
  overview: load("app/api/dashboard/route"),
  budgets: load("app/api/budgets/route"),
};

function closeDb() {
  getDb().close();
  delete globalThis.financesDb;
}
after(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

async function request(route, { method = "GET", id, body, query = "", status = 200, headers = {} } = {}) {
  const response = await routes[route][method](new Request(`http://localhost/api/${route}?${query}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  }), { params: Promise.resolve({ id: String(id) }) });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  return json;
}

function fixture(date, amount, category = "Travel", source = "demo", merchant = "Test Hotel") {
  const db = getDb();
  const account = db.prepare("SELECT id FROM accounts WHERE source=? AND type='checking' LIMIT 1").get(source).id;
  return Number(db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, 'Event fixture', ?, ?, ?, ?)`).run(account, date, merchant, amount, category, category, source).lastInsertRowid);
}

test("existing Demo databases receive events once; deleting events preserves transactions; reset reseeds", async () => {
  getDb().exec("DELETE FROM transactions WHERE id IN (SELECT transaction_id FROM event_transactions); DROP TABLE event_transactions; DROP TABLE events");
  closeDb();
  const initial = await request("events");
  assert.equal(initial.demo, true);
  assert.deepEqual(initial.events.map(row => row.name), ["Ski Weekend", "City Weekend"]);
  const { event, transactions } = await request("event", { id: initial.events[0].id });
  assert.deepEqual([event.grossSpend, event.reimbursements, event.netCost, event.transactionCount], [721.4, 160, 561.4, 4]);
  assert.ok(transactions.some(row => row.amount < 0));
  const transactionCount = getDb().prepare("SELECT count(*) FROM transactions").pluck().get();
  for (const row of initial.events) await request("event", { method: "DELETE", id: row.id });
  closeDb();
  assert.deepEqual((await request("events")).events, []);
  assert.equal(getDb().prepare("SELECT count(*) FROM transactions").pluck().get(), transactionCount);
  assert.equal(getDb().prepare("SELECT count(*) FROM event_transactions").pluck().get(), 0);
  resetDemo(getDb());
  assert.equal((await request("events")).events.length, 2);
  assert.equal(getDb().prepare("SELECT count(*) FROM event_transactions").pluck().get(), 8);
});

test("event CRUD handles optional fields, validates changes, and guards mutations", async () => {
  for (const body of [
    {}, { name: " " }, { name: "Trip", notes: 3 }, { name: "Trip", budget_amount: 0 },
    { name: "Trip", budget_amount: 1.005 }, { name: "Trip", start_date: "2026-02-29" },
    { name: "Trip", start_date: "2026-03-02", end_date: "2026-03-01" }, { name: "Trip", type: "Festival" },
  ]) await request("events", { method: "POST", body, status: 400 });
  await request("events", { method: "POST", body: { name: "Trip", demo: false }, status: 409 });
  await request("events", { method: "POST", body: { name: "Trip" }, headers: { "sec-fetch-site": "cross-site" }, status: 403 });
  const { id } = await request("events", { method: "POST", body: { name: " Weekend " } });
  assert.deepEqual(await request("event", { id }), {
    demo: true, event: { id, name: "Weekend", start_date: null, end_date: null, notes: null, budget_amount: null,
      transactionCount: 0, grossSpend: 0, reimbursements: 0, netCost: 0 }, transactions: [], categories: [],
  });
  await request("event", { method: "PATCH", id, body: { start_date: "2026-03-02", end_date: "2026-03-03", budget_amount: 130.25, notes: " Shared cabin " } });
  await request("event", { method: "PATCH", id, body: { start_date: "2026-03-04" }, status: 400 });
  await request("event", { method: "PATCH", id, body: { budget_amount: null } });
  const { event } = await request("event", { id });
  assert.deepEqual([event.start_date, event.end_date, event.budget_amount, event.notes], ["2026-03-02", "2026-03-03", null, "Shared cabin"]);
  await request("event", { method: "DELETE", id, headers: { "sec-fetch-site": "cross-site" }, status: 403 });
  await request("event", { method: "DELETE", id });
  await request("event", { id, status: 404 });
  await request("event", { id: "bad", status: 400 });
});

test("picker filters by window and search, attaches atomically, and assignment leaves Overview and Budgets unchanged", async () => {
  const { id } = await request("events", { method: "POST", body: { name: "Winter escape", end_date: "2026-12-11" } });
  const { id: other } = await request("events", { method: "POST", body: { name: "Other trip" } });
  const early = fixture("2026-10-01", 50.99, "Entertainment");
  const before = fixture("2026-12-06", 22.65);
  const after = fixture("2026-12-16", -60);
  const outside = fixture("2026-12-17", 14);
  const pick = async query => (await request("picker", { id, query: "search=event+fixture&" + query })).transactions.map(row => row.id);
  assert.deepEqual(await pick(""), [after, before]);
  assert.deepEqual(await pick("allDates=true"), [outside, after, before, early]);
  assert.deepEqual((await request("picker", { id, query: "search=no-matches" })).transactions, []);
  await request("picker", { id, query: "page=0", status: 400 });
  const candidates = await request("picker", { id: other });
  assert.equal(candidates.transactions.length, 50);
  assert.equal(candidates.hasNext, true);
  const next = await request("picker", { id: other, query: "page=2" });
  assert.ok(next.transactions.length > 0 && !next.transactions.some(row => candidates.transactions.some(first => first.id === row.id)));
  const change = (eventId, action, ids, status = 200) => request("picker", { id: eventId, method: "PATCH", body: { action, ids }, status });
  const reports = () => Promise.all(["overview", "budgets"].map(route => request(route, { query: "month=2026-12" })));
  const original = await reports();
  await change(id, "attach", [], 400);
  await change(id, "attach", [before, 888888], 404);
  assert.deepEqual(await pick(""), [after, before]);
  await change(id, "attach", [before, after, early, early]);
  await change(other, "attach", [outside, before], 409);
  assert.deepEqual(await pick("allDates=true"), [outside]);
  const { event, categories } = await request("event", { id });
  assert.deepEqual([event.grossSpend, event.reimbursements, event.netCost, event.transactionCount], [73.64, 60, 13.64, 3]);
  assert.deepEqual(categories, [
    { category: "Entertainment", grossSpend: 50.99, reimbursements: 0, netCost: 50.99 },
    { category: "Travel", grossSpend: 22.65, reimbursements: 60, netCost: -37.35 },
  ]);
  assert.deepEqual(await reports(), original);

  const assign = (transaction, event_id, status = 200) => request("assignment", { id: transaction, method: "PATCH", body: { event_id }, status });
  const activity = async () => (await request("activity", { query: "search=event+fixture&month=2026-12" })).transactions.find(row => row.id === before);
  assert.deepEqual([(await activity()).event_id, (await activity()).event_name, (await activity()).category], [id, "Winter escape", "Travel"]);
  await assign(before, "bad", 400);
  await assign(before, other);
  await change(id, "remove", [before, after]);
  assert.equal((await activity()).event_id, other);
  assert.deepEqual((await request("event", { id })).transactions.map(row => row.id), [early]);
  await assign(before, null);
  assert.equal((await activity()).event_id, null);
  await assign(before, other);
  getDb().prepare("DELETE FROM transactions WHERE id=?").run(before);
  assert.equal((await request("event", { id: other })).event.transactionCount, 0);
});

test("real events and transactions cannot cross the Demo boundary, even after a Demo reset", async () => {
  const demo = (await request("events")).events.find(row => row.name === "Ski Weekend");
  const demoTransaction = (await request("event", { id: demo.id })).transactions[0].id;
  const db = getDb();
  const account = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES ('Bank', 'Bank', 'checking', 'csv')").run().lastInsertRowid;
  try {
    assert.deepEqual(await request("events"), { demo: false, events: [] });
    const { id } = await request("events", { method: "POST", body: { name: "Real outing", demo: false } });
    const realTransaction = fixture("2026-12-20", 76, "Travel", "csv");
    const assign = (transaction, event_id, status = 200) => request("assignment", { id: transaction, method: "PATCH", body: { event_id }, status });
    await request("event", { id: demo.id, status: 404 });
    await request("event", { id: demo.id, method: "DELETE", status: 404 });
    await request("picker", { id: demo.id, status: 404 });
    assert.deepEqual((await request("picker", { id })).transactions.map(row => row.id), [realTransaction]);
    await request("picker", { id, method: "PATCH", body: { action: "attach", ids: [demoTransaction] }, status: 404 });
    await assign(demoTransaction, id, 404);
    await assign(realTransaction, demo.id, 404);
    await assign(realTransaction, id);
    resetDemo(db);
    assert.deepEqual((await request("events")).events.map(row => row.id), [id]);
    assert.equal((await request("event", { id })).event.netCost, 76);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
  }
});

test("Plaid sync moves event assignments from pending to posted transactions", async t => {
  const env = process.env;
  process.env = { ...env, PLAID_CLIENT_ID: "test", PLAID_SECRET: "test", PLAID_ENV: "sandbox" };
  const db = getDb();
  const itemId = "event-item";
  db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
    VALUES (?, 'Bank', ?, 'transactions', 'sandbox')`).run(itemId, encryptSecret("test-token", db.name));
  t.after(() => {
    process.env = env;
    db.prepare("DELETE FROM transactions WHERE source='plaid'").run();
    db.prepare("DELETE FROM accounts WHERE plaid_item_id=?").run(itemId);
    db.prepare("DELETE FROM plaid_items WHERE item_id=?").run(itemId);
  });
  const charge = { account_id: "event-account", date: "2026-12-19", name: "Lift ticket", amount: 65 };
  const rental = { ...charge, name: "Ski rental", transaction_id: "rental", pending: true };
  plaidPage = { added: [{ ...charge, transaction_id: "pending-ticket", pending: true }, rental], modified: [], removed: [],
    has_more: false, next_cursor: "pending" };
  assert.equal((await syncWithPlaid(db)).synced, 2);
  const idFor = db.prepare("SELECT id FROM transactions WHERE plaid_transaction_id=?").pluck();
  const isPending = db.prepare("SELECT is_pending FROM transactions WHERE plaid_transaction_id=?").pluck();
  const pendingId = idFor.get("pending-ticket");
  const rentalId = idFor.get("rental");
  assert.equal(isPending.get("pending-ticket"), 1);
  assert.equal(isPending.get("rental"), 1);
  const { id } = await request("events", { method: "POST", body: { name: "Ski day", demo: false } });
  await request("assignment", { method: "PATCH", id: pendingId, body: { event_id: id } });

  const posted = { ...charge, amount: 68, transaction_id: "posted-ticket", pending_transaction_id: "pending-ticket", pending: false };
  plaidPage = { added: [posted], modified: [{ ...rental, pending: false }], removed: [{ transaction_id: "pending-ticket" }], has_more: false, next_cursor: "posted" };
  assert.equal((await syncWithPlaid(db)).synced, 2);
  assert.equal(idFor.get("pending-ticket"), undefined);
  const postedId = idFor.get("posted-ticket");
  assert.notEqual(postedId, pendingId);
  assert.equal(isPending.get("posted-ticket"), 0);
  assert.equal(idFor.get("rental"), rentalId);
  assert.equal(isPending.get("rental"), 0);
  const detail = await request("event", { id });
  assert.deepEqual(detail.transactions.map(row => [row.id, row.amount]), [[postedId, 68]]);
});

test("Plaid AI charges are available to Events and manual categories survive resync", async t => {
  const env = process.env;
  process.env = { ...env, PLAID_CLIENT_ID: "test", PLAID_SECRET: "test", PLAID_ENV: "sandbox" };
  const db = getDb();
  const itemId = "ai-event-item";
  db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
    VALUES (?, 'Bank', ?, 'transactions', 'sandbox')`).run(itemId, encryptSecret("test-token", db.name));
  t.after(() => {
    process.env = env;
    db.prepare("DELETE FROM events WHERE source='real' AND name='AI tools'").run();
    db.prepare("DELETE FROM transactions WHERE plaid_transaction_id IN ('ai-charge', 'other-charge')").run();
    db.prepare("DELETE FROM accounts WHERE plaid_item_id=?").run(itemId);
    db.prepare("DELETE FROM plaid_items WHERE item_id=?").run(itemId);
  });

  const charge = { transaction_id: "ai-charge", account_id: "event-account", date: "2026-12-19",
    name: "Card purchase", original_description: "STRIPE *X.AI *GROK", amount: 25,
    personal_finance_category: { detailed: "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE" } };
  const unrelated = { ...charge, transaction_id: "other-charge", original_description: "Runway Fashion" };
  plaidPage = { added: [charge, unrelated], modified: [], removed: [], has_more: false, next_cursor: "added" };
  assert.equal((await syncWithPlaid(db)).synced, 2);
  const { transactions } = await request("activity", { query: "category=AI" });
  assert.deepEqual(transactions.map(row => row.description), [charge.original_description]);
  assert.deepEqual((await request("overview", { query: "month=2026-12" })).recurringSubscriptions,
    [{ merchant: charge.name, category: "AI", amount: charge.amount, date: charge.date }]);
  const [{ id: transactionId }] = transactions;
  const { id } = await request("events", { method: "POST", body: { name: "AI tools", demo: false } });
  await request("assignment", { method: "PATCH", id: transactionId, body: { event_id: id } });
  assert.deepEqual((await request("event", { id })).categories,
    [{ category: "AI", grossSpend: 25, reimbursements: 0, netCost: 25 }]);

  db.prepare("UPDATE transactions SET category_override='Utilities' WHERE id=?").run(transactionId);
  plaidPage = { added: [], modified: [{ ...charge, amount: 28 }], removed: [], has_more: false, next_cursor: "modified" };
  assert.equal((await syncWithPlaid(db)).synced, 1);
  assert.deepEqual((await request("event", { id })).categories,
    [{ category: "Utilities", grossSpend: 28, reimbursements: 0, netCost: 28 }]);
});

test("Transactions event choices distinguish dates for events with the same name", async () => {
  const name = "Ski weekend";
  const dates = [
    { start_date: "2026-12-18", end_date: "2026-12-20" },
    { start_date: "2027-01-15" },
    { end_date: "2027-02-21" },
    {},
  ];
  for (const range of dates) await request("events", { method: "POST", body: { name, ...range } });
  const { events } = await request("activity");
  assert.deepEqual(events.filter(event => event.name === name).map(eventOptionLabel), [
    "Ski weekend (Dec 18, 2026 – Dec 20, 2026)",
    "Ski weekend (Jan 15, 2027)",
    "Ski weekend (Ends Feb 21, 2027)",
    "Ski weekend",
  ]);
});
