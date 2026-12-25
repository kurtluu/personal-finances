import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { after, test } from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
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
    id.startsWith("@/") ? load(id.slice(2)) : require(id), exports);
  return exports;
}

const dir = mkdtempSync(join(tmpdir(), "personal-finances-goals-"));
process.env.FINANCES_DB_PATH = join(dir, "goals.db");
process.env.PLAID_CLIENT_ID = "";
process.env.PLAID_SECRET = "";
const { getDb } = load("lib/db");
const { listGoals, requiredMonthly } = load("lib/goals");
const collection = load("app/api/goals/route");
const detail = load("app/api/goals/[id]/route");
const sync = load("app/api/sync/route");

function closeDb() {
  getDb().close();
  delete globalThis.financesDb;
}

after(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

async function request(method, id, body, status = 200, headers = {}) {
  const req = new Request("http://localhost/api/goals", {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
  const response = await (id === undefined ? collection[method](req) : detail[method](req, { params: Promise.resolve({ id }) }));
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  return json;
}

async function syncAction(body) {
  const response = await sync.POST(new Request("http://localhost/api/sync", {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  }));
  const json = await response.json();
  assert.equal(response.status, 200, JSON.stringify(json));
  return json;
}

const payload = { name: "Road trip", target_amount: 1000 };
const goalById = (id, today) => listGoals(getDb(), today).goals.find(goal => goal.id === id);

test("demo goals seed existing workspaces, can all be deleted, and only reseed on reset", async () => {
  getDb().exec("DROP TABLE savings_goals");
  closeDb();
  const initial = await request("GET");
  assert.equal(initial.demo, true);
  assert.equal(initial.goals.length, 4);
  assert.ok(initial.goals.every(goal => goal.account));
  for (const goal of initial.goals) await request("DELETE", String(goal.id));
  closeDb();
  const empty = await request("GET");
  assert.deepEqual(empty.goals, []);
  assert.deepEqual(empty.summary, { totalFunded: 0, totalTarget: 0, overallProgress: 0, totalMonthlyNeeded: 0,
    totalLiquidCash: 24934.29, totalAllocated: 0, unallocatedCash: 24934.29, overAllocatedCount: 0 });
  await syncAction({ action: "reset_demo" });
  const reset = await request("GET");
  assert.deepEqual(reset.goals.map(goal => goal.name), initial.goals.map(goal => goal.name));
  assert.ok(reset.goals.every(goal => goal.account && !initial.goals.some(old => old.id === goal.id)));
});

test("goals CRUD validates changes and keeps archived goals out of summary totals", async () => {
  const { id } = await request("POST", undefined, { ...payload, name: " Road trip ", notes: " Weekend away ", demo: true });
  const goal = goalById(id);
  assert.deepEqual([goal.name, goal.notes, goal.kind, goal.account, goal.fundedAmount, goal.paceStatus, goal.requiredMonthly],
    ["Road trip", "Weekend away", "savings_goal", null, 0, "no_target_date", null]);
  const credit = getDb().prepare("SELECT id FROM accounts WHERE source='demo' AND type='credit' LIMIT 1").get();
  for (const change of [{ target_amount: -1 }, { target_amount: 0 }, { target_amount: "120" }, { name: " " },
    { allocated_amount: -1 }, { allocated_amount: 2.345 }, { monthly_contribution: -1 }, { target_date: "2026-02-29" },
    { target_date: "2028-2-29" }, { kind: "other" }, { funding_mode: "other" }, { account_id: credit.id },
    { notes: 123 }, { archived: 1 }, { source: "real" }, {}]) {
    await request("PATCH", String(id), change, 400);
  }
  await request("POST", undefined, { ...payload, target_amount: -500 }, 400);
  await request("POST", undefined, payload, 403, { "sec-fetch-site": "cross-site" });
  await request("DELETE", String(id), undefined, 403, { "sec-fetch-site": "cross-site" });
  await request("DELETE", "bad-id", undefined, 400);
  await request("PATCH", String(id), { kind: "sinking_fund", allocated_amount: 400, target_date: "2028-02-29", notes: null });
  assert.equal(goalById(id).progressPercent, 40);
  const before = (await request("GET")).summary;
  await request("PATCH", String(id), { archived: true });
  const archived = goalById(id);
  assert.deepEqual([archived.kind, archived.notes, archived.target_date, archived.archived], ["sinking_fund", null, "2028-02-29", true]);
  const after = (await request("GET")).summary;
  assert.equal(after.totalFunded, before.totalFunded - 400);
  assert.equal(after.totalTarget, before.totalTarget - 1000);
  await request("PATCH", String(id), { archived: false });
  assert.equal(goalById(id).archived, false);
  assert.deepEqual(await request("DELETE", String(id)), { deleted: true });
  await request("PATCH", String(id), { name: "Missing" }, 404);
  await request("DELETE", String(id), undefined, 404);
});

test("overall progress does not count money saved beyond each goal's target", async () => {
  const { summary: baseline } = await request("GET");
  const { id: surplus } = await request("POST", undefined, { ...payload, allocated_amount: 20000 });
  const { id: shortfall } = await request("POST", undefined, { ...payload, allocated_amount: 50 });
  const { summary } = await request("GET");
  assert.equal(summary.totalFunded, baseline.totalFunded + 20050);
  assert.equal(summary.totalTarget, baseline.totalTarget + 2000);
  assert.equal(summary.overallProgress, (baseline.totalFunded + 1050) / summary.totalTarget * 100);
  await request("DELETE", String(surplus));
  await request("DELETE", String(shortfall));
});

test("unknown account balances do not produce an allocation shortfall", async () => {
  const db = getDb();
  const insert = db.prepare("INSERT INTO accounts (name, institution, type, source, balance) VALUES (?, 'Test', 'cash', 'csv', ?)");
  const unknown = insert.run("CSV cash", null).lastInsertRowid;
  const known = insert.run("Cash", 100).lastInsertRowid;
  const { id: unknownGoal } = await request("POST", undefined, { ...payload, account_id: unknown, allocated_amount: 75 });
  const { id: knownGoal } = await request("POST", undefined, { ...payload, account_id: known, allocated_amount: 125 });
  const report = await request("GET");
  const account = report.accounts.find(account => account.id === unknown);
  assert.deepEqual([account.balance, account.allocatedTotal, account.unallocatedBalance, account.overAllocated], [null, 75, null, false]);
  assert.equal(report.summary.totalLiquidCash, 100);
  assert.equal(report.summary.totalAllocated, 200);
  assert.equal(report.summary.unallocatedCash, -25);
  assert.equal(report.summary.overAllocatedCount, 1);
  await request("DELETE", String(unknownGoal));
  await request("DELETE", String(knownGoal));
  db.prepare("DELETE FROM accounts WHERE id IN (?, ?)").run(unknown, known);
});

test("live balances, manual allocations, and date-based pace use the scoped accounts", async () => {
  const db = getDb();
  const cash = db.prepare("INSERT INTO accounts (name, institution, type, source, balance) VALUES ('Cash', 'Cash', 'cash', 'demo', 350.25)").run().lastInsertRowid;
  const { id: manual } = await request("POST", undefined, {
    ...payload, account_id: cash, allocated_amount: 150.05, target_date: "2028-04-02", monthly_contribution: 500,
  });
  const { id: full } = await request("POST", undefined, {
    ...payload, account_id: cash, funding_mode: "full_balance", allocated_amount: 99, target_date: "2028-02-29",
  });
  const today = "2028-03-01";
  const report = listGoals(db, today);
  const account = report.accounts.find(account => account.id === cash);
  assert.deepEqual([account.balance, account.allocatedTotal, account.unallocatedBalance, account.overAllocated],
    [350.25, 500.30, -150.05, true]);
  assert.equal(report.summary.overAllocatedCount, 1);
  const manualGoal = goalById(manual, today);
  const fullGoal = goalById(full, today);
  assert.deepEqual([manualGoal.fundedAmount, manualGoal.remainingAmount, manualGoal.monthsRemaining, manualGoal.requiredMonthly, manualGoal.paceStatus],
    [150.05, 849.95, 1, 849.95, "behind"]);
  assert.deepEqual([fullGoal.fundedAmount, fullGoal.monthsRemaining, fullGoal.requiredMonthly, fullGoal.paceStatus],
    [350.25, 0, 649.75, "overdue"]);
  await request("PATCH", String(manual), { target_date: "2028-03-30", monthly_contribution: 850 });
  assert.deepEqual([goalById(manual, today).monthsRemaining, goalById(manual, today).paceStatus], [0, "on_track"]);
  db.prepare("UPDATE accounts SET balance=1400 WHERE id=?").run(cash);
  const funded = goalById(full, today);
  assert.deepEqual([funded.fundedAmount, funded.progressPercent, funded.requiredMonthly, funded.paceStatus], [1400, 100, null, "completed"]);
  db.prepare("UPDATE accounts SET balance=-25 WHERE id=?").run(cash);
  assert.equal(goalById(full, today).fundedAmount, 0);
  await request("PATCH", String(manual), { archived: true });
  assert.equal(listGoals(db, today).summary.overAllocatedCount, 0);
  await syncAction({ action: "reset_demo" });
});

test("monthly recommendations round up to payable cents and meet the target pace", async () => {
  assert.equal(requiredMonthly(0.07, 0), 0.07);
  assert.equal(requiredMonthly(0.071, 0), 0.08);
  assert.equal(requiredMonthly(10.02, 3), 3.34);

  const today = "2028-01-01";
  const { id } = await request("POST", undefined, { ...payload, target_amount: 100, target_date: "2028-04-01", monthly_contribution: 33.33 });
  const goal = goalById(id, today);
  assert.deepEqual([goal.requiredMonthly, goal.paceStatus], [33.34, "behind"]);
  await request("PATCH", String(id), { monthly_contribution: goal.requiredMonthly });
  assert.equal(goalById(id, today).paceStatus, "on_track");

  const db = getDb();
  const account = db.prepare("INSERT INTO accounts (name, institution, type, source, balance) VALUES ('Fractional cash', 'Test', 'cash', 'demo', 99.999)")
    .run().lastInsertRowid;
  await request("PATCH", String(id), { account_id: account, funding_mode: "full_balance", target_date: today, monthly_contribution: 0 });
  const due = goalById(id, today);
  assert.deepEqual([due.remainingAmount, due.requiredMonthly, due.paceStatus], [0.01, 0.01, "behind"]);
  await request("DELETE", String(id));
  db.prepare("DELETE FROM accounts WHERE id=?").run(account);
});

test("real goals stay isolated through demo reset and survive a Plaid disconnect", async () => {
  const db = getDb();
  const demoGoal = (await request("GET")).goals[0];
  db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
    VALUES ('goals-bank', 'Test', '', 'transactions', 'sandbox')`).run();
  const bank = db.prepare(`INSERT INTO accounts (name, institution, type, source, balance, plaid_item_id)
    VALUES ('Bank', 'Test', 'savings', 'plaid', 600, 'goals-bank')`).run().lastInsertRowid;
  db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES ('CSV', 'Test', 'checking', 'csv')").run();
  const empty = await request("GET");
  assert.equal(empty.demo, false);
  assert.deepEqual(empty.goals, []);
  await request("POST", undefined, { ...payload, demo: true }, 409);
  await request("POST", undefined, { ...payload, account_id: demoGoal.account_id }, 400);
  await request("PATCH", String(demoGoal.id), { name: "Wrong scope" }, 404);
  await request("DELETE", String(demoGoal.id), undefined, 404);
  const { id } = await request("POST", undefined, { ...payload, account_id: bank, allocated_amount: 125, funding_mode: "full_balance" });
  assert.equal(goalById(id).fundedAmount, 600);
  await syncAction({ action: "reset_demo" });
  assert.deepEqual((await request("GET")).goals.map(goal => goal.id), [id]);
  await syncAction({ action: "disconnect_plaid", itemId: "goals-bank" });
  const goal = goalById(id);
  assert.deepEqual([goal.account_id, goal.account, goal.fundedAmount], [null, null, 125]);
  assert.deepEqual((await request("GET")).accounts.map(account => account.name), ["CSV"]);
  db.prepare("DELETE FROM accounts WHERE source='csv'").run();
  assert.equal((await request("GET")).demo, true);
  await request("DELETE", String(id), undefined, 404);
});
