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

const { evaluateAlerts, getAlerts, getAlertSettings, updateAlertSettings, spendingSpikes,
  duplicateCharges, priceIncreases, expiringCredits, syncErrors } = load("alerts");
const { configuredChannels, sendNotification } = load("notifications");
const { disconnectPlaidItem } = load("plaid");
const now = new Date("2030-06-27T12:00:00Z");
const at = iso => new Date(iso);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "alerts-test-"));
  const oldPath = process.env.FINANCES_DB_PATH;
  process.env.FINANCES_DB_PATH = join(dir, "db.sqlite");
  const db = load("db").getDb();
  if (oldPath === undefined) delete process.env.FINANCES_DB_PATH;
  else process.env.FINANCES_DB_PATH = oldPath;
  t.after(() => {
    db.close();
    delete globalThis.financesDb;
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec("DELETE FROM transactions; DELETE FROM recurring_schedules; UPDATE credit_cards SET statement_credits_json='[]'");
  return db;
}

function account(db, source) {
  return db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES ('Test', 'Bank', 'credit', ?)").run(source).lastInsertRowid;
}

function transactions(db) {
  return db.prepare(`INSERT INTO transactions (account_id, source, date, merchant_name, description, amount,
    category, original_category, hidden_by_rule, is_transfer) VALUES (?, ?, ?, ?, '', ?, ?, 'Other', ?, ?)`);
}

test("spending checks three closed months and a recent large charge, excluding transfers and the other source", t => {
  const db = fixture(t);
  const real = account(db, "plaid");
  const demo = account(db, "demo");
  const add = transactions(db);
  for (const month of ["03", "04", "05"]) add.run(real, "plaid", `2030-${month}-12`, "Shop", 200, "Shopping", 0, 0);
  add.run(real, "plaid", "2030-06-02", "Shop", 300, "Shopping", 0, 0);
  add.run(real, "plaid", "2030-06-21", "Computer Store", 500, "Electronics", 0, 0);
  add.run(real, "plaid", "2030-06-20", "Old large charge", 500, "Shopping", 0, 1);
  add.run(real, "plaid", "2030-06-27", "Hidden", 999, "Shopping", 1, 0);
  add.run(real, "plaid", "2030-06-28", "Future", 999, "Shopping", 0, 0);
  add.run(real, "plaid", "2030-06-27", "Refund", -999, "Shopping", 0, 0);
  add.run(demo, "demo", "2030-06-27", "Demo", 999, "Shopping", 0, 0);
  const settings = getAlertSettings(db, "real");
  const ctx = { db, source: "real", settings, now };
  const found = spendingSpikes(ctx);
  assert.deepEqual(found.map(alert => alert.title), ["Electronics spending is up", "Shopping spending is up", "Unusually large charge at Computer Store"]);
  assert.deepEqual(found[1].meta, { category: "Shopping", current: 300, average: 200, month: "2030-06-01", accountIds: [real] });
  assert.deepEqual(spendingSpikes({ ...ctx, settings: { ...settings, spike_min_dollars: 501, large_charge_dollars: 501 } }), []);
});

test("a large charge stays deduped when Plaid replaces the transaction ID and shifts its date", async t => {
  const db = fixture(t);
  const first = account(db, "plaid");
  const second = account(db, "plaid");
  const add = transactions(db);
  updateAlertSettings(db, "real", { spike_min_dollars: 10000, duplicate_charge_enabled: false });
  const pending = add.run(first, "plaid", "2030-06-22", "Apple Retail Store", 500, "Shopping", 0, 0).lastInsertRowid;
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false }), { created: 1 });
  const originalAlert = getAlerts(db).alerts[0];
  db.prepare("DELETE FROM transactions WHERE id=?").run(pending);
  const posted = add.run(first, "plaid", "2030-06-27", " APPLE  STORE ", 500, "Shopping", 0, 0).lastInsertRowid;
  assert.notEqual(pending, posted);
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false }), { created: 0 });
  assert.equal(getAlerts(db).alerts[0].id, originalAlert.id);
  assert.match(getAlerts(db).alerts[0].body, /2030-06-27/);
  add.run(second, "plaid", "2030-06-27", "Apple Store", 500, "Shopping", 0, 0);
  add.run(first, "plaid", "2030-06-27", "Apple Store", 500.01, "Shopping", 0, 0);
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false }), { created: 2 });
  add.run(first, "plaid", "2030-06-27", "Apple Store", 500, "Shopping", 0, 0);
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false }), { created: 1 });
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false }), { created: 0 });
  add.run(first, "plaid", "2030-07-03", "Apple Store", 500, "Shopping", 0, 0);
  assert.deepEqual(await evaluateAlerts(db, { now: at("2030-07-03"), dispatch: false }), { created: 1 });
});

test("duplicate charges match normalized merchant, exact amount and account within three days", t => {
  const db = fixture(t);
  const first = account(db, "plaid");
  const second = account(db, "plaid");
  const add = transactions(db);
  add.run(first, "plaid", "2030-03-01", "Apple Retail Store", 21, "Shopping", 0, 0);
  add.run(first, "plaid", "2030-03-04", " APPLE  STORE ", 21, "Shopping", 0, 0);
  add.run(first, "plaid", "2030-03-05", "Apple Store", 21.01, "Shopping", 0, 0);
  add.run(first, "plaid", "2030-03-05", "Apple Store", 21, "Shopping", 1, 0);
  add.run(first, "plaid", "2030-03-08", "Apple Store", 21, "Shopping", 0, 0);
  add.run(second, "plaid", "2030-03-08", "Apple Store", 21, "Shopping", 0, 0);
  assert.equal(duplicateCharges({ db, source: "real", now }).length, 1);
  assert.deepEqual(duplicateCharges({ db, source: "demo", now }), []);
});

test("a returned charge does not block a replacement duplicate alert for the same later charge", async t => {
  const db = fixture(t);
  const real = account(db, "plaid");
  const add = transactions(db);
  const [first, returned, last] = ["2030-06-24", "2030-06-25", "2030-06-26"].map(date =>
    add.run(real, "plaid", date, "Camera Store", 75, "Shopping", 0, 0).lastInsertRowid);
  updateAlertSettings(db, "real", { spending_spike_enabled: false });
  const evaluate = () => evaluateAlerts(db, { now, dispatch: false });
  const pair = db.prepare("SELECT json_extract(meta_json, '$.transactionIds') FROM alerts WHERE dedupe_key=?").pluck();
  const key = JSON.stringify(["real", "duplicate_charge", last]);
  assert.deepEqual(await evaluate(), { created: 2 });
  assert.deepEqual(JSON.parse(pair.get(key)), [returned, last]);

  db.prepare("UPDATE transactions SET is_returned=1 WHERE id=?").run(returned);
  assert.deepEqual(getAlerts(db).alerts, []);
  assert.deepEqual(await evaluate(), { created: 1 });
  assert.deepEqual(JSON.parse(pair.get(key)), [first, last]);
  assert.equal(getAlerts(db).alerts.length, 1);
  assert.deepEqual(await evaluate(), { created: 0 });
});

test("active in-scope recurring prices qualify at either threshold but unchanged prices do not", t => {
  const db = fixture(t);
  const add = db.prepare(`INSERT INTO recurring_schedules
    (source, merchant_name, category, kind, cadence, amount, previous_amount, next_renewal_date, status)
    VALUES (?, ?, 'Subscriptions', ?, 'monthly', ?, ?, '2030-07-05', ?)`);
  add.run("real", "Streaming", "subscription", 10.5, 10, "active");
  add.run("real", "Water company", "bill", 102, 100, "active");
  db.prepare("UPDATE recurring_schedules SET is_variable=1 WHERE merchant_name='Water company'").run();
  add.run("real", "Small change", "bill", 101, 100, "active");
  add.run("real", "New bill", "bill", 100, null, "active");
  add.run("real", "Paused", "subscription", 40, 10, "paused");
  add.run("demo", "Demo service", "subscription", 30, 10, "active");
  assert.deepEqual(priceIncreases({ db, source: "real", settings: getAlertSettings(db, "real") }).map(a => a.title),
    ["Streaming price increased", "Water company price increased"]);
});

test("explicit and cadence credit expiries respect cutoffs and prorated annual usage", t => {
  const db = fixture(t);
  db.prepare("UPDATE credit_cards SET statement_credits_json=? WHERE id=(SELECT MIN(id) FROM credit_cards)").run(JSON.stringify([
    { name: "Explicit", amount: 100, used: 50, expiresOn: "2030-07-11" },
    { name: "Used explicit", amount: 100, used: 100, expiresOn: "2030-06-28" },
    { name: "Past", amount: 100, used: 0, expiresOn: "2030-06-26" },
    { name: "Later", amount: 100, used: 0, expiresOn: "2030-07-12" },
    { name: "Monthly", amount: 120, used: 59, cadence: "Monthly" },
    { name: "Used monthly", amount: 120, used: 60, cadence: "Monthly" },
    { name: "Half-year", amount: 100, used: 40, cadence: "Semiannual" },
    { name: "Used half-year", amount: 100, used: 50, cadence: "Semiannual" },
    { name: "Annual", amount: 100, used: 50, cadence: "Annual" },
  ]));
  const settings = getAlertSettings(db, "demo");
  const names = date => expiringCredits({ db, settings, now: date }).map(alert => alert.meta.credit);
  assert.deepEqual(names(now), ["Explicit", "Monthly", "Half-year"]);
  assert.deepEqual(names(at("2030-06-24")), ["Past", "Half-year"]);
  assert.deepEqual(names(at("2030-12-31")), ["Monthly", "Used monthly", "Half-year", "Used half-year", "Annual"]);
});

test("unused prior allowances do not inflate a periodic credit reminder", t => {
  const db = fixture(t);
  db.prepare("UPDATE credit_cards SET statement_credits_json=? WHERE id=(SELECT MIN(id) FROM credit_cards)").run(JSON.stringify([
    { name: "Unused monthly", amount: 120, used: 0, cadence: "Monthly" },
    { name: "Partially used monthly", amount: 120, used: 117, cadence: "Monthly" },
    { name: "Unused half-year", amount: 100, used: 0, cadence: "Semiannual" },
    { name: "Partially used half-year", amount: 100, used: 85, cadence: "Semiannual" },
    { name: "Explicit allowance", amount: 120, used: 20, cadence: "Monthly", expiresOn: "2030-12-31" },
  ]));
  const settings = getAlertSettings(db, "demo");
  const alerts = expiringCredits({ db, settings, now: at("2030-12-28") });
  assert.deepEqual(alerts.map(alert => alert.body.match(/\$[\d.]+/)[0]), ["$10.00", "$3.00", "$50.00", "$15.00", "$100.00"]);
});

test("anniversary-based credits require an explicit expiry", t => {
  const db = fixture(t);
  const update = db.prepare("UPDATE credit_cards SET statement_credits_json=? WHERE id=(SELECT MIN(id) FROM credit_cards)");
  const travel = { name: "Annual Travel Credit", amount: 300, used: 50, cadence: "Annual", notes: "Renews on the account Anniversary" };
  const calendar = { name: "Calendar-year Credit", amount: 120, used: 0, cadence: "Annual" };
  const settings = getAlertSettings(db, "demo");
  const names = date => expiringCredits({ db, settings, now: at(date) }).map(alert => alert.meta.credit);
  update.run(JSON.stringify([{ ...travel, expiresOn: "" }, calendar]));
  assert.deepEqual(names("2030-12-27"), ["Calendar-year Credit"]);
  update.run(JSON.stringify([{ ...travel, expiresOn: "2030-06-30" }, calendar]));
  assert.deepEqual(names("2030-06-27"), ["Annual Travel Credit"]);
  assert.deepEqual(names("2030-12-27"), ["Calendar-year Credit"]);
});

test("sync alerts distinguish failed, reconnect and stale; cooldown is rolling and auto-sync gates staleness", async t => {
  const db = fixture(t);
  const add = db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode, status, last_synced_at)
    VALUES (?, ?, 'private-token', 'transactions', 'sandbox', ?, ?)`);
  add.run("bank-1", "Reconnection Bank", "reconnect_required", null);
  add.run("bank-2", "Failed Bank", "sync_error", now.toISOString());
  add.run("bank-3", "Stale Bank", "active", "2030-06-25T11:59:59Z");
  add.run("bank-4", "Fresh Bank", "active", "2030-06-25T12:00:01Z");
  const settings = getAlertSettings(db, "real");
  assert.deepEqual(syncErrors({ db, source: "real", settings, now }).map(a => a.meta.status), ["reconnect_required", "sync_error", "stale"]);
  assert.deepEqual(syncErrors({ db, source: "demo", settings, now }), []);
  db.exec("UPDATE sync_state SET auto_sync_enabled=0");
  assert.equal(syncErrors({ db, source: "real", settings, now }).length, 2);
  assert.deepEqual(await evaluateAlerts(db, { now }), { created: 2 });
  assert.deepEqual(await evaluateAlerts(db, { now: at("2030-06-28T11:59:59Z") }), { created: 0 });
  db.prepare("UPDATE plaid_items SET status='reconnect_required' WHERE item_id='bank-2'").run();
  assert.deepEqual(await evaluateAlerts(db, { now: at("2030-06-28T11:59:59Z") }), { created: 1 });
  assert.deepEqual(await evaluateAlerts(db, { now: at("2030-06-28T12:00:00Z") }), { created: 1 });
  assert.equal(getAlerts(db).alerts.length, 4);
  assert.doesNotMatch(JSON.stringify(getAlerts(db)), /private-token/);
});

test("Plaid disconnect removes its item and account alerts without deleting other sources", async t => {
  const db = fixture(t);
  const addItem = db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode, status)
    VALUES (?, ?, '', 'transactions', 'sandbox', 'sync_error')`);
  const addAccount = db.prepare(`INSERT INTO accounts (name, institution, type, source, plaid_item_id)
    VALUES ('Test', 'Bank', 'credit', 'plaid', ?)`);
  addItem.run("remove-me", "Disconnected Bank");
  addItem.run("keep-me", "Other Bank");
  const removed = addAccount.run("remove-me").lastInsertRowid;
  const kept = addAccount.run("keep-me").lastInsertRowid;
  const add = transactions(db);
  add.run(removed, "plaid", "2030-06-21", "Private purchase", 500, "Shopping", 0, 0);
  add.run(removed, "plaid", "2030-06-22", "Private purchase", 500, "Shopping", 0, 0);
  add.run(kept, "plaid", "2030-06-22", "Kept purchase", 500, "Dining", 0, 0);
  db.prepare(`INSERT INTO recurring_schedules (source, merchant_name, category, cadence, amount, previous_amount, next_renewal_date, account_id)
    VALUES ('real', 'Private bill', 'Subscriptions', 'monthly', 12, 10, '2030-07-01', ?)`).run(removed);
  db.prepare(`INSERT INTO alerts (source, dedupe_key, type, severity, title, body, meta_json)
    VALUES ('demo', 'demo-alert', 'spending_spike', 'warning', 'Demo purchase', 'Demo data', ?)`).run(JSON.stringify({ accountId: removed }));
  await evaluateAlerts(db, { now, dispatch: false });
  assert.deepEqual(getAlerts(db).alerts.map(alert => alert.title).sort(), [
    "Dining spending is up", "Disconnected Bank: sync failed", "Other Bank: sync failed",
    "Possible duplicate: Private purchase", "Private bill price increased", "Shopping spending is up",
    "Unusually large charge at Kept purchase", "Unusually large charge at Private purchase", "Unusually large charge at Private purchase",
  ]);
  await disconnectPlaidItem(db, "remove-me");
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false }), { created: 0 });
  assert.deepEqual(getAlerts(db).alerts.map(alert => alert.title).sort(), [
    "Dining spending is up", "Other Bank: sync failed", "Unusually large charge at Kept purchase",
  ]);
  assert.ok(db.prepare("SELECT 1 FROM alerts WHERE dedupe_key='demo-alert'").get());
  assert.ok(db.prepare("SELECT 1 FROM recurring_schedules WHERE merchant_name='Private bill'").get());
});

test("Plaid disconnect follows older transaction and item alert references without deleting alerts for another link", async t => {
  const db = fixture(t);
  const link = db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
    VALUES (?, 'Bank', '', 'transactions', 'sandbox')`);
  const linkAccount = db.prepare(`INSERT INTO accounts (name, institution, type, source, plaid_item_id)
    VALUES ('Test', 'Bank', 'credit', 'plaid', ?)`);
  link.run("disconnected-link");
  link.run("retained-link");
  const disconnected = linkAccount.run("disconnected-link").lastInsertRowid;
  const retained = linkAccount.run("retained-link").lastInsertRowid;
  const add = transactions(db);
  const disconnectedCharge = add.run(disconnected, "plaid", "2030-06-27", "Removed purchase", 500, "Shopping", 0, 0).lastInsertRowid;
  const retainedCharge = add.run(retained, "plaid", "2030-06-27", "Retained purchase", 500, "Shopping", 0, 0).lastInsertRowid;
  const alert = db.prepare(`INSERT INTO alerts (source, dedupe_key, type, severity, title, body, meta_json)
    VALUES ('real', ?, ?, 'warning', ?, 'Older alert', ?)`);
  const oldAlert = (type, title, key, meta) => alert.run(JSON.stringify(["real", type, ...key]), type, title, JSON.stringify(meta));
  oldAlert("spending_spike", "Removed large charge", ["large", disconnectedCharge], { transactionId: disconnectedCharge });
  oldAlert("spending_spike", "Retained large charge", ["large", retainedCharge], { transactionId: retainedCharge });
  oldAlert("duplicate_charge", "Removed duplicate", [disconnectedCharge], { transactionIds: [disconnectedCharge] });
  oldAlert("sync_error", "Removed sync error", ["disconnected-link", "sync_error", now.toISOString()], { status: "sync_error" });
  await disconnectPlaidItem(db, "disconnected-link");
  assert.deepEqual(getAlerts(db).alerts.map(({ title }) => title), ["Retained large charge"]);
});

test("Slack and ntfy reject insecure or malformed endpoints without sending", async () => {
  const message = { title: "Private charge", body: "Financial details" };
  const neverFetch = () => assert.fail("Invalid notification URLs must not reach fetch");
  for (const url of ["http://example.invalid/topic", "not a URL", ""]) {
    const env = { ALERTS_SLACK_WEBHOOK_URL: url, ALERTS_NTFY_URL: url, ALERTS_NTFY_TOKEN: "private" };
    assert.deepEqual(configuredChannels(env), { slack: false, email: false, push: false });
    for (const channel of ["slack", "push"]) assert.equal(await sendNotification(channel, message, neverFetch, env), "Not configured");
  }
});

test("evaluation dedupes alerts, delivers only real alerts and retries only failed configured channels", async t => {
  const db = fixture(t);
  const env = {
    ALERTS_SLACK_WEBHOOK_URL: "https://example.invalid/slack", ALERTS_NTFY_URL: "https://example.invalid/topic",
    ALERTS_NTFY_TOKEN: "push-token", ALERTS_RESEND_API_KEY: "email-token",
    ALERTS_EMAIL_TO: "receiver@example.invalid", ALERTS_EMAIL_FROM: "sender@example.invalid",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  assert.deepEqual(configuredChannels(env), { slack: true, email: true, push: true });
  assert.deepEqual(configuredChannels({ ALERTS_RESEND_API_KEY: "only-token" }), { slack: false, email: false, push: false });
  const enabled = { slack_enabled: true, email_enabled: true, push_enabled: true, spending_spike_enabled: false };
  updateAlertSettings(db, "demo", enabled);
  updateAlertSettings(db, "real", enabled);
  const dbAdd = db.prepare(`INSERT INTO recurring_schedules
    (source, merchant_name, category, cadence, amount, previous_amount, next_renewal_date)
    VALUES (?, ?, 'Subscriptions', 'monthly', 12, 10, '2030-07-05')`);
  dbAdd.run("demo", "Demo Plan");
  dbAdd.run("real", "Real Plan");
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok: url !== env.ALERTS_NTFY_URL || requests.length > 3, status: 503 };
  };
  assert.deepEqual(await evaluateAlerts(db, { now, fetchImpl }), { created: 1 });
  assert.equal(requests.length, 0);
  account(db, "plaid");
  assert.deepEqual(await evaluateAlerts(db, { now, dispatch: false, fetchImpl }), { created: 1 });
  assert.equal(requests.length, 0);
  assert.deepEqual(await evaluateAlerts(db, { now, fetchImpl }), { created: 0 });
  assert.equal(requests.length, 3);
  const slack = requests.find(request => request.url === env.ALERTS_SLACK_WEBHOOK_URL);
  const push = requests.find(request => request.url === env.ALERTS_NTFY_URL);
  const email = requests.find(request => request.url === "https://api.resend.com/emails");
  assert.match(JSON.parse(slack.options.body).text, /Real Plan price increased/);
  assert.equal(push.options.headers.Authorization, "Bearer push-token");
  assert.match(push.options.body, /Real Plan price increased/);
  assert.equal(email.options.headers.Authorization, "Bearer email-token");
  assert.deepEqual(JSON.parse(email.options.body).to, [env.ALERTS_EMAIL_TO]);
  assert.equal(getAlerts(db).alerts[0].delivery_error, "push: HTTP 503");
  assert.equal(getAlerts(db).alerts[0].delivered_at, null);
  await evaluateAlerts(db, { now, fetchImpl });
  assert.deepEqual(requests.slice(3).map(request => request.url), [env.ALERTS_NTFY_URL]);
  assert.equal(getAlerts(db).alerts[0].delivery_error, null);
  assert.equal(getAlerts(db).alerts[0].delivered_at, now.toISOString());
  await evaluateAlerts(db, { now, fetchImpl });
  assert.equal(requests.length, 4);
  assert.equal(db.prepare("SELECT delivered_at FROM alerts WHERE source='demo'").get().delivered_at, null);
});
