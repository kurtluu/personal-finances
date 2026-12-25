import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
const modules = new Map();
function load(name) {
  if (modules.has(name)) return modules.get(name);
  const exports = {};
  modules.set(name, exports);
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  new Function("require", "exports", outputText)(id => id.startsWith("./") ? load(id.slice(2)) : require(id), exports);
  return exports;
}

const { advanceRenewal, inferCadence, priceHike, detectRecurringSchedules, getRecurringData, updateRecurringSchedule } = load("recurring");
const { getAlertSettings, priceIncreases } = load("alerts");

test("cadence inference clusters distinct dates with reasonable drift", () => {
  for (const [cadence, dates] of [
    ["weekly", ["2026-01-15", "2026-01-01", "2026-01-08", "2026-01-08", "2026-01-23"]],
    ["biweekly", ["2026-01-02", "2026-01-16", "2026-01-31"]],
    ["monthly", ["2026-01-31", "2026-02-28", "2026-03-31"]],
    ["quarterly", ["2026-01-01", "2026-04-03", "2026-07-01"]],
    ["annual", ["2023-09-21", "2024-09-20", "2025-09-21"]],
  ]) assert.equal(inferCadence(dates), cadence);
  assert.equal(inferCadence([]), null);
  assert.equal(inferCadence(["2026-01-31", "2026-02-30"]), null);
  assert.equal(inferCadence(["2026-01-01", "2026-01-07", "2026-02-06"]), null);
});

test("monthly charge inference accepts only calendar-aligned weekend shifts outside the usual tolerance", () => {
  const options = { allowWeekendShifts: true };
  const dates = ["2024-12-06", "2025-01-08", "2025-02-10", "2025-03-07"];
  assert.equal(inferCadence(dates), null);
  assert.equal(inferCadence(dates, options), "monthly");
  assert.equal(inferCadence(["2024-11-29", "2025-01-01", "2025-02-03", "2025-02-28"], options), "monthly");
  assert.equal(inferCadence(["2026-11-30", "2026-12-30", "2027-02-01", "2027-02-26"], options), "monthly");
  for (const irregular of [
    [...dates.slice(0, -1), "2025-03-06"],
    [...dates.slice(0, -1), "2025-05-08"],
    ["2025-01-08", "2025-02-12", "2025-03-19"],
    ["2025-01-08", "2025-02-30"],
    [],
  ]) assert.equal(inferCadence(irregular, options), null);
});

test("UTC renewals clamp February, restore anchor days, and cross years", () => {
  assert.equal(advanceRenewal("2024-01-31", "monthly"), "2024-02-29");
  assert.equal(advanceRenewal("2025-01-31", "monthly"), "2025-02-28");
  assert.equal(advanceRenewal("2025-01-31", "monthly", 2), "2025-03-31");
  assert.equal(advanceRenewal("2024-02-29", "annual"), "2025-02-28");
  assert.equal(advanceRenewal("2026-11-30", "quarterly"), "2027-02-28");
  assert.equal(advanceRenewal("2026-12-25", "biweekly"), "2027-01-08");
});

test("price hikes require an absolute and relative increase, excluding variable bills", () => {
  assert.deepEqual(priceHike(17.99, 15.99, false), { hasPriceHike: true, priceHikeAmount: 2, priceHikePct: 12.51 });
  assert.equal(priceHike(21, 20, false).hasPriceHike, true);
  for (const args of [[12, 10, true], [5.99, 5, false], [102, 100, false], [10, null, false], [10, 0, false]]) {
    assert.deepEqual(priceHike(...args), { hasPriceHike: false, priceHikeAmount: 0, priceHikePct: 0 });
  }
});

function recurringDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "recurring-test-"));
  const previousPath = process.env.FINANCES_DB_PATH;
  process.env.FINANCES_DB_PATH = join(dir, "test.db");
  const db = load("db").getDb();
  t.after(() => {
    db.close();
    delete globalThis.financesDb;
    if (previousPath === undefined) delete process.env.FINANCES_DB_PATH;
    else process.env.FINANCES_DB_PATH = previousPath;
    rmSync(dir, { force: true, recursive: true });
  });
  return db;
}

test("weekend-shifted membership charges create a monthly bill but irregular charges do not", t => {
  const db = recurringDb(t);
  db.prepare("DELETE FROM transactions WHERE source='demo'").run();
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, '', 45, 'Memberships', 'Memberships', 'demo')`);
  for (const date of ["2025-10-31", "2025-11-28", "2025-12-31", "2026-02-02"]) {
    insert.run(account, date, "Gym Membership");
    insert.run(account, date, "Fitness Drop-ins");
  }
  insert.run(account, "2026-02-27", "Gym Membership");
  insert.run(account, "2026-02-26", "Fitness Drop-ins");

  assert.equal(detectRecurringSchedules(db).detectedCount, 1);
  assert.deepEqual(getRecurringData(db, "2026-03").schedules.map(row =>
    [row.merchantName, row.kind, row.cadence, row.lastChargedDate]),
  [["Gym Membership", "bill", "monthly", "2026-02-27"]]);
});

test("a first-of-month charge posted in February does not create a phantom March renewal", t => {
  const db = recurringDb(t);
  db.prepare("DELETE FROM transactions WHERE source='demo'").run();
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, '', 45, 'Memberships', 'Memberships', 'demo')`);
  for (const [merchant, dates] of [
    ["Friday the 28th", ["2024-11-29", "2025-01-01", "2025-01-31", "2025-02-28"]],
    ["Friday the 27th", ["2025-12-01", "2026-01-01", "2026-02-02", "2026-02-27"]],
  ]) {
    for (const date of dates) insert.run(account, date, merchant);
  }
  for (const date of ["2025-08-29", "2025-09-30", "2025-10-30", "2025-11-28", "2025-12-30", "2026-01-30"]) {
    insert.run(account, date, "Thirtieth of the Month");
  }
  detectRecurringSchedules(db);

  const billed = getRecurringData(db, "2026-03").schedules.find(row => row.merchantName === "Friday the 27th");
  assert.equal(billed.lastChargedDate, "2026-02-27");
  assert.equal(billed.nextRenewalDate, "2026-04-01");
  const events = (month, merchant) => getRecurringData(db, month).calendar.events
    .filter(event => event.merchantName === merchant).map(event => event.date);
  for (const [year, day] of [[2025, 28], [2026, 27]]) {
    const merchant = `Friday the ${day}th`;
    assert.deepEqual(events(`${year}-02`, merchant), [`${year}-02-${day}`]);
    assert.deepEqual(events(`${year}-03`, merchant), []);
    assert.deepEqual(events(`${year}-04`, merchant), [`${year}-04-01`]);
  }
  assert.deepEqual(events("2026-02", "Thirtieth of the Month"), ["2026-02-28"]);
  assert.deepEqual(events("2026-03", "Thirtieth of the Month"), ["2026-03-30"]);
});

test("equally good monthly weekend-shift matches preserve the observed month-end anchor", t => {
  const db = recurringDb(t);
  db.prepare("DELETE FROM transactions WHERE source='demo'").run();
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, 'Month-end Membership', '', 45, 'Memberships', 'Memberships', 'demo')`);
  for (const date of ["2026-08-31", "2026-09-30", "2026-10-30", "2026-11-30"]) insert.run(account, date);
  assert.equal(detectRecurringSchedules(db).detectedCount, 1);
  assert.equal(getRecurringData(db, "2026-12").schedules[0].nextRenewalDate, "2026-12-31");
  const { renewalAnchorDay } = db.prepare(`SELECT renewal_anchor_day AS renewalAnchorDay
    FROM recurring_schedules WHERE source='demo' AND merchant_name='Month-end Membership'`).get();
  assert.equal(renewalAnchorDay, 31);
});

test("calendar projects clamped renewals and detection preserves edited or paused schedules", t => {
  const db = recurringDb(t);
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source, hidden_by_rule)
    VALUES (?, ?, ?, '', ?, 'Subscriptions', 'Subscriptions', 'demo', ?)`);
  insert.run(account, "2026-12-31", "Calendar Streaming", 20, 0);
  insert.run(account, "2027-01-31", "calendar streaming", 21, 0);
  insert.run(account, "2027-02-15", "Calendar streaming", 100, 1);
  detectRecurringSchedules(db);
  const february = getRecurringData(db, "2027-02");
  const schedule = february.schedules.find(row => row.merchantName.toLowerCase() === "calendar streaming");
  assert.equal(schedule.lastChargedDate, "2027-01-31");
  assert.equal(schedule.hasPriceHike, true);
  assert.deepEqual(february.calendar.events.filter(event => event.id === schedule.id).map(event => event.date), ["2027-02-28"]);
  assert.deepEqual(getRecurringData(db, "2027-03").calendar.events.filter(event => event.id === schedule.id)
    .map(event => event.date), ["2027-03-31"]);
  const edited = updateRecurringSchedule(db, schedule.id, { status: "paused", amount: 9, nextRenewalDate: "2027-03-30", notes: "Custom" });
  insert.run(account, "2027-02-28", "Calendar Streaming", 23, 0);
  detectRecurringSchedules(db);
  const march = getRecurringData(db, "2027-03");
  assert.deepEqual(march.schedules.find(row => row.id === schedule.id), edited);
  assert.equal(march.calendar.events.some(event => event.id === schedule.id), false);
  assert.equal(march.summary.pausedCount, 1);
  assert.deepEqual(getRecurringData(db, "2026-01").calendar.events, []);
});

test("AI usage charges do not create schedules or replace a fixed plan from the same merchant", t => {
  const db = recurringDb(t);
  db.prepare("DELETE FROM transactions WHERE source='demo'").run();
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, ?, ?, 'AI', 'AI', 'demo')`);
  const usageCharges = [
    ["ChatGPT API", "", 15, 31],
    ["Anthropic API", "", 25, 25],
    ["Replicate Credit", "", 30, 50],
  ];
  for (const [merchant, description, previous, latest] of usageCharges) {
    insert.run(account, "2027-01-05", merchant, description, previous);
    insert.run(account, "2027-02-05", merchant, description, latest);
  }
  insert.run(account, "2027-01-05", "OpenAI", "Monthly subscription", 20);
  insert.run(account, "2027-02-05", "OpenAI", "Monthly subscription", 25);
  insert.run(account, "2027-02-05", "OpenAI", "API usage", 35);
  insert.run(account, "2027-03-05", "OpenAI", "API usage", 45);
  detectRecurringSchedules(db);

  const schedules = getRecurringData(db, "2027-02").schedules;
  assert.deepEqual(schedules.map(row => row.merchantName), ["OpenAI"]);
  const [fixed] = schedules;
  assert.deepEqual([fixed.kind, fixed.isVariable, fixed.hasPriceHike], ["subscription", false, true]);
  assert.deepEqual([fixed.previousAmount, fixed.amount, fixed.lastChargedDate], [20, 25, "2027-02-05"]);
  assert.deepEqual(priceIncreases({ db, source: "demo", settings: getAlertSettings(db, "demo") }).map(row => row.title),
    ["OpenAI price increased"]);
});

test("renaming a detected schedule keeps its original merchant identity on re-detection", t => {
  const db = recurringDb(t);
  const before = getRecurringData(db, "2027-01");
  const netflix = before.schedules.find(row => row.merchantName === "Netflix");
  updateRecurringSchedule(db, netflix.id, { merchantName: "Streaming at Home" });
  db.prepare("UPDATE transactions SET merchant_name='NETFLIX' WHERE merchant_name='Netflix'").run();
  detectRecurringSchedules(db);
  const after = getRecurringData(db, "2027-01");
  assert.equal(after.summary.activeCount, before.summary.activeCount);
  assert.equal(after.summary.monthlyRunRate, before.summary.monthlyRunRate);
  assert.equal(after.schedules.find(row => row.id === netflix.id).merchantName, "Streaming at Home");
  assert.equal(after.schedules.some(row => row.merchantName.toLowerCase() === "netflix"), false);
  assert.deepEqual(after.calendar.events.filter(event => event.id === netflix.id).map(event => event.merchantName), ["Streaming at Home"]);
});

test("one-off purchases do not replace charges used to track a subscription", t => {
  const db = recurringDb(t);
  const month = "2027-01";
  const before = getRecurringData(db, month);
  const netflix = before.schedules.find(row => row.merchantName === "Netflix");
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, 'Netflix', '', 90, ?, ?, 'demo')`);
  insert.run(netflix.accountId, "2026-12-02", "Shopping", "Shopping");
  insert.run(netflix.accountId, "2026-12-15", "Shopping", "Shopping");
  insert.run(netflix.accountId, "2026-12-16", "Utilities", "Utilities");
  detectRecurringSchedules(db);
  const after = getRecurringData(db, month);
  assert.deepEqual(after.schedules.find(row => row.id === netflix.id), netflix);
  assert.deepEqual(after.calendar.events, before.calendar.events);
});

test("a February charge preserves the 31st for future month-end renewals", t => {
  const db = recurringDb(t);
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, 'Month-end Streaming', '', 20, 'Subscriptions', 'Subscriptions', 'demo')`);
  insert.run(account, "2027-01-31");
  insert.run(account, "2027-02-28");
  detectRecurringSchedules(db);
  const march = getRecurringData(db, "2027-03");
  const tracked = march.schedules.find(row => row.merchantName === "Month-end Streaming");
  const dates = month => getRecurringData(db, month).calendar.events.filter(event => event.id === tracked.id).map(event => event.date);
  assert.equal(tracked.lastChargedDate, "2027-02-28");
  assert.equal(tracked.nextRenewalDate, "2027-03-31");
  assert.deepEqual(dates("2027-02"), ["2027-02-28"]);
  assert.deepEqual(dates("2027-03"), ["2027-03-31"]);
  assert.deepEqual(dates("2027-04"), ["2027-04-30"]);
  assert.deepEqual(dates("2027-05"), ["2027-05-31"]);
  updateRecurringSchedule(db, tracked.id, { nextRenewalDate: "2027-03-27" });
  assert.deepEqual(dates("2027-05"), ["2027-05-27"]);
});

test("only a latest month-end charge can inherit a higher day from charge history", t => {
  const db = recurringDb(t);
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, '', 20, 'Subscriptions', 'Subscriptions', 'demo')`);
  for (const [merchant, chargeDates, month, renewal] of [
    ["First-day Streaming", ["2026-10-30", "2026-11-01", "2026-12-01"], "2027-01", "2027-01-01"],
    ["Month-end Streaming", ["2026-01-31", "2026-02-28"], "2026-03", "2026-03-31"],
    ["April Streaming", ["2026-03-31", "2026-04-30"], "2026-05", "2026-05-31"],
  ]) {
    for (const date of chargeDates) insert.run(account, date, merchant);
    detectRecurringSchedules(db);
    const { calendar } = getRecurringData(db, month);
    assert.deepEqual(calendar.events.filter(event => event.merchantName === merchant).map(event => event.date), [renewal]);
  }
});
