import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import ts from "typescript";
import { statementPdf } from "./statement-fixture.mjs";

const dir = mkdtempSync(join(tmpdir(), "personal-finances-test-"));
const dbPath = join(dir, "test.db");
delete process.env.APP_ENCRYPTION_KEY;
const cryptoSource = readFileSync(new URL("../src/lib/crypto.ts", import.meta.url), "utf8");
const { outputText: cryptoModule } = ts.transpileModule(cryptoSource, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { decryptSecret, encryptSecret, ensureEncryptionKey, isEncrypted } = await import(
  `data:text/javascript;base64,${Buffer.from(cryptoModule).toString("base64")}`
);
let child, address, log = "";

async function startServer() {
  log = "";
  child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", "0"], {
    env: { ...process.env, FINANCES_DB_PATH: dbPath, APP_ENCRYPTION_KEY: "", PLAID_CLIENT_ID: "", PLAID_SECRET: "", NEXT_TELEMETRY_DISABLED: "1",
      ALERTS_SLACK_WEBHOOK_URL: "", ALERTS_NTFY_URL: "", ALERTS_RESEND_API_KEY: "", ALERTS_EMAIL_TO: "", ALERTS_EMAIL_FROM: "" },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log += chunk; });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null) break;
    const uri = /http:\/\/127\.0\.0\.1:\d+/.exec(log)?.[0];
    if (uri && log.includes("Ready")) { address = uri; return; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Next test server did not start:\n${log}`);
}

async function stopServer() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const ended = once(child, "exit");
    child.kill("SIGTERM");
    await ended;
  }
}

before(startServer);
after(async () => {
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

async function request(path, method = "GET", body, expected = 200) {
  const res = await fetch(`${address}/api/${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, expected, `${method} ${path}: ${JSON.stringify(json)}`);
  return json;
}

test("password lock protects pages and APIs, rotates sessions on password change, and can be disabled", async () => {
  const password = "fixture password";
  const replacement = "updated fixture password";
  const rejected = { error: "Authentication required." };
  const send = (path, { body, cookie, headers } = {}) => fetch(address + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { ...(body && { "Content-Type": "application/json" }), ...(cookie && { Cookie: cookie }), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const auth = async (body, expected, options) => {
    const res = await send("/api/auth", { body, ...options });
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return { data, cookie: res.headers.get("set-cookie") };
  };
  const getSession = (header, secure = false) => {
    assert.match(header, /^pf_session=[^;]+/);
    for (const attribute of [/; Path=\//i, /; HttpOnly/i, /; SameSite=lax/i, /; Max-Age=604800/i]) assert.match(header, attribute);
    assert.equal(/; Secure/i.test(header), secure);
    return header.split(";")[0];
  };
  const protectedApi = async (cookie, expected) => {
    const response = await send("/api/dashboard", { cookie });
    assert.equal(response.status, expected);
    if (expected === 401) assert.deepEqual(await response.json(), rejected);
  };

  try {
    assert.deepEqual((await auth(undefined, 200)).data, { enabled: false, authenticated: true });
    await protectedApi(undefined, 200);
    await auth({ action: "enable", password }, 403, { headers: { "Sec-Fetch-Site": "cross-site" } });
    await auth({ action: "enable", password: "short" }, 400);
    const enabled = await auth({ action: "enable", password }, 200);
    assert.deepEqual(enabled.data, { enabled: true, authenticated: true });
    const session = getSession(enabled.cookie);
    assert.deepEqual((await auth(undefined, 200)).data, { enabled: true, authenticated: false });
    await protectedApi(undefined, 401);
    await protectedApi(session + "x", 401);
    assert.equal((await send("/api/sync", { body: { action: "reset_demo" } })).status, 401);
    const page = await send("/settings");
    assert.equal(page.status, 307);
    assert.equal(new URL(page.headers.get("location"), address).pathname, "/unlock");
    assert.equal((await send("/unlock")).status, 200);
    assert.equal((await send("/icon.svg")).status, 200);
    await protectedApi(session, 200);
    assert.equal((await send("/settings", { cookie: session })).status, 200);

    await auth({ action: "enable", password }, 409);
    assert.deepEqual((await auth({ action: "login", password: "wrong password" }, 401)).data, { error: "Incorrect password." });
    const login = await auth({ action: "login", password }, 200, { headers: { "X-Forwarded-Proto": "https" } });
    const loginSession = getSession(login.cookie, true);
    await protectedApi(loginSession, 200);
    await auth({ action: "change_password", currentPassword: password, newPassword: replacement }, 401);
    await auth({ action: "change_password", currentPassword: "wrong", newPassword: replacement }, 401, { cookie: loginSession });
    const changed = await auth({ action: "change_password", currentPassword: password, newPassword: replacement }, 200, { cookie: loginSession });
    const newSession = getSession(changed.cookie);
    await protectedApi(session, 401);
    await protectedApi(loginSession, 401);
    await protectedApi(newSession, 200);
    await auth({ action: "login", password }, 401);
    const logout = await auth({ action: "logout" }, 200, { cookie: newSession });
    assert.match(logout.cookie, /^pf_session=;.*Max-Age=0/i);
    assert.deepEqual(logout.data, { enabled: true, authenticated: false });
    await protectedApi(undefined, 401);
    await auth({ action: "disable", currentPassword: replacement }, 401);
    const relogin = getSession((await auth({ action: "login", password: replacement }, 200)).cookie);
    await auth({ action: "disable", currentPassword: password }, 401, { cookie: relogin });
    const disabled = await auth({ action: "disable", currentPassword: replacement }, 200, { cookie: relogin });
    assert.match(disabled.cookie, /^pf_session=;.*Max-Age=0/i);
    assert.deepEqual(disabled.data, { enabled: false, authenticated: true });
    await protectedApi(undefined, 200);
  } finally {
    const db = new Database(dbPath);
    db.exec("UPDATE auth_settings SET enabled=0, password_hash=NULL, session_secret=NULL, session_version=session_version+1 WHERE id=1");
    db.close();
  }
});

function csvSkip(reason, rows) {
  const [label, detail] = {
    duplicate: ["Duplicate transaction", "This transaction was already imported."],
    invalid_date: ["Invalid date", "Unrecognized date: 2/31/2027"],
  }[reason];
  return { reason, label, count: rows.length, samples: rows.map(row => ({ row, detail })) };
}

test("alerts API validates settings and actions and scopes the inbox, status changes, and demo reset", async () => {
  const initial = await request("alerts");
  assert.equal(initial.demo, true);
  assert.equal(initial.settings.spike_percent, 35);
  assert.equal(initial.settings.duplicate_charge_enabled, true);
  assert.deepEqual(initial.channels, { slack: false, email: false, push: false });
  await request("alerts", "POST", { action: "unknown" }, 400);
  await request("alerts", "POST", { action: "test", channel: "unrecognized" }, 400);
  await request("alerts", "POST", { action: "test" }, 409);
  await request("alerts", "PATCH", { spike_percent: 53, cooldown_hours: 0 }, 400);
  await request("alerts", "PATCH", { slack_enabled: 1 }, 400);
  await request("alerts", "PATCH", { unrelated: true }, 400);
  assert.equal((await request("alerts")).settings.spike_percent, 35);
  const { settings } = await request("alerts", "PATCH", {
    spike_percent: 55, duplicate_charge_enabled: false, spending_spike_enabled: false, credit_expiring_enabled: false,
  });
  assert.equal(settings.spike_percent, 55);
  assert.equal(settings.duplicate_charge_enabled, false);
  const db = new Database(join(dir, "test.db"));
  const insert = db.prepare(`INSERT INTO recurring_schedules
    (source, merchant_name, category, cadence, amount, previous_amount, next_renewal_date, is_manual)
    VALUES (?, ?, 'Subscriptions', 'monthly', 30, 20, '2026-12-20', 1)`);
  try {
    insert.run("demo", "Alert API Demo");
    insert.run("real", "Alert API Real");
    const hiddenId = db.prepare(`INSERT INTO alerts (source, dedupe_key, type, severity, title, body)
      VALUES ('real', 'fixture:alert', 'price_increase', 'info', 'Real alert', 'Real test')`).run().lastInsertRowid;
    assert.ok((await request("alerts", "POST", { action: "evaluate" })).created >= 1);
    assert.equal((await request("alerts", "POST", { action: "evaluate" })).created, 0);
    const list = await request("alerts");
    const alert = list.alerts.find(item => item.title === "Alert API Demo price increased");
    assert.ok(alert);
    assert.equal(list.alerts.some(item => item.id === hiddenId), false);
    assert.equal(alert.status, "unread");
    await request(`alerts/${hiddenId}`, "PATCH", { status: "read" }, 404);
    await request("alerts/wrong", "PATCH", { status: "read" }, 400);
    await request(`alerts/${alert.id}`, "PATCH", { status: "invalid" }, 400);
    await request(`alerts/${alert.id}`, "PATCH", { status: "read" });
    assert.equal((await request("alerts")).unreadCount, list.unreadCount - 1);
    await request(`alerts/${alert.id}`, "PATCH", { status: "dismissed" });
    assert.ok((await request("alerts")).alerts.find(item => item.id === alert.id).dismissed_at);
    await request(`alerts/${alert.id}`, "PATCH", { status: "unread" });
    assert.equal((await request("alerts")).alerts.find(item => item.id === alert.id).dismissed_at, null);
    await request("sync", "POST", { action: "reset_demo" });
    assert.deepEqual((await request("alerts")).alerts, []);
    assert.ok(db.prepare("SELECT 1 FROM alerts WHERE id=?").get(hiddenId));
  } finally {
    db.exec("DELETE FROM recurring_schedules WHERE merchant_name IN ('Alert API Demo','Alert API Real'); DELETE FROM alerts WHERE dedupe_key='fixture:alert'; DELETE FROM alert_settings");
    db.close();
  }
});

test("demo dashboard, transaction filters, and balances reconcile; empty months and invalid filters are handled", async () => {
  const dashboard = await request("dashboard");
  assert.equal(dashboard.demo, true);
  assert.equal(dashboard.month, "2026-12");
  assert.equal(dashboard.availableMonths.length, 4);
  assert.equal(dashboard.spendOverTime.daily.length, 31);
  assert.equal(dashboard.hidden.count, 3);
  assert.equal(dashboard.hidden.creditCardPayments, 1250);
  assert.equal(dashboard.hidden.transfers, 800);
  assert.equal(dashboard.recurringSubscriptions.length, 7);
  assert.equal(dashboard.kpis.income, 8060);
  const { transactions, accounts } = await request("transactions?month=2026-12");
  assert.equal(accounts.length, 10);
  const labels = Object.fromEntries(accounts.map(row => [row.name, row.label]));
  assert.equal(labels["Amex Gold"], "Amex Gold · American Express");
  assert.equal(labels["Chase Checking"], "Chase Checking");
  assert.equal(transactions.length, 37);
  const spend = transactions.filter(row => row.category !== "Income").reduce((sum, row) => sum + row.amount, 0);
  assert.equal(dashboard.kpis.spending, Number(spend.toFixed(2)));
  assert.equal(dashboard.range, null);
  assert.equal(dashboard.kpis.lastMonthSpending, dashboard.kpis.previousPeriodSpending);
  assert.equal(dashboard.kpis.threeMonthAverage, dashboard.kpis.priorPeriodsAverage);
  assert.equal((await request("transactions?month=2026-12&includeHidden=true")).transactions.length, 40);
  assert.equal((await request("transactions?category=Dining&search=Ramen")).transactions.length, 4);
  assert.equal((await request("transactions?search=no-such-merchant")).transactions.length, 0);
  const empty = await request("dashboard?month=2025-02");
  assert.equal(empty.kpis.spending, 0);
  assert.equal(empty.spendOverTime.daily.length, 28);
  assert.deepEqual(empty.topMerchants, []);
  await request("dashboard?month=2025-13", "GET", undefined, 400);
  await request("transactions?accountId=nope", "GET", undefined, 400);
  const net = await request("net-worth");
  assert.equal(net.history.length, 6);
  assert.equal(net.assets.length, 6);
  assert.equal(net.liabilities.length, 4);
  assert.equal(net.cashFlow.at(-1).net, dashboard.kpis.cashFlow);
});

test("dashboard includeHidden includes transfers, CC payments, and hidden-by-rule rows while excluding returned rows", async () => {
  const base = await request("dashboard?month=2026-12");
  assert.equal(base.includeHidden, false);
  assert.equal(base.spendByCategory.some(row => row.category === "Transfer"), false);

  const withHidden = await request("dashboard?month=2026-12&includeHidden=true");
  assert.equal(withHidden.includeHidden, true);
  assert.equal(withHidden.kpis.spending, Number((base.kpis.spending + 800).toFixed(2)));
  assert.equal(withHidden.spendByCategory.find(row => row.category === "Transfer")?.current, 800);
  assert.equal(withHidden.topMerchants.some(row => row.merchant === "Chase Credit Card Payment" && row.amount === 1250), true);
  assert.equal(withHidden.topMerchants.some(row => row.merchant === "Internal transfer to Ally" && row.amount === 800), true);
  const decMonthly = withHidden.spendOverTime.monthly.find(row => row.month === "2026-12");
  assert.equal(decMonthly?.spending, withHidden.kpis.spending);
  const day15Base = base.spendOverTime.daily.find(row => row.date === "2026-12-15").spending;
  const day15Hidden = withHidden.spendOverTime.daily.find(row => row.date === "2026-12-15").spending;
  assert.equal(day15Hidden, Number((day15Base + 800).toFixed(2)));
  assert.deepEqual(await request("dashboard?month=2026-12&includeHidden=1"), withHidden);

  const exportRes = await fetch(`${address}/api/export?type=dashboard&format=json&month=2026-12&includeHidden=true`);
  assert.equal(exportRes.status, 200);
  assert.deepEqual(await exportRes.json(), withHidden);

  const db = new Database(join(dir, "test.db"));
  const account = db.prepare("SELECT id FROM accounts WHERE source='demo' LIMIT 1").get().id;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount,
    category, original_category, is_cc_payment, hidden_by_rule, is_returned, source) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, 'demo')`);
  let hiddenRuleId, returnedId, ccIncomeId;
  try {
    hiddenRuleId = insert.run(account, "2026-12-16", "Hidden Rule Cafe", 42.5, "Dining", "Dining", 0, 1, 0).lastInsertRowid;
    returnedId = insert.run(account, "2026-12-16", "Returned Jacket", 99, "Shopping", "Shopping", 0, 0, 1).lastInsertRowid;
    ccIncomeId = insert.run(account, "2026-12-16", "Payment Thank You", -1250, "Income", "Income", 1, 0, 0).lastInsertRowid;
    const withoutHidden = await request("dashboard?month=2026-12");
    assert.equal(withoutHidden.kpis.spending, base.kpis.spending);
    assert.equal(withoutHidden.kpis.income, base.kpis.income);
    const included = await request("dashboard?month=2026-12&includeHidden=true");
    assert.equal(included.kpis.spending, Number((withHidden.kpis.spending + 42.5).toFixed(2)));
    assert.equal(included.kpis.income, base.kpis.income);
    assert.equal(
      included.spendByCategory.find(row => row.category === "Dining").current,
      Number((base.spendByCategory.find(row => row.category === "Dining").current + 42.5).toFixed(2)),
    );
    assert.equal(
      included.spendByCategory.find(row => row.category === "Shopping").current,
      base.spendByCategory.find(row => row.category === "Shopping").current,
    );
  } finally {
    if (hiddenRuleId) db.prepare("DELETE FROM transactions WHERE id=?").run(hiddenRuleId);
    if (returnedId) db.prepare("DELETE FROM transactions WHERE id=?").run(returnedId);
    if (ccIncomeId) db.prepare("DELETE FROM transactions WHERE id=?").run(ccIncomeId);
    db.close();
  }
});

test("transaction totals aggregate all matching credits and debits, including hidden rows when requested", async () => {
  const db = new Database(join(dir, "test.db"));
  const insertAccount = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES (?, 'Test', 'checking', 'test')");
  const account = insertAccount.run("Totals Test").lastInsertRowid;
  const other = insertAccount.run("Other Totals Test").lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount,
    category, original_category, is_transfer, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'test')`);
  try {
    for (const [id, date, merchant, description, amount, category, transfer = 0] of [
      [account, "2026-12-01", "Justin", "", 25.12, "Dining"],
      [account, "2026-12-02", "Refund", "Payment from Justin", -10.01, "Dining"],
      [account, "2026-12-03", "Justin", "", -40.25, "Dining", 1],
      [account, "2026-12-04", "Other merchant", "", 100, "Dining"],
      [account, "2026-12-05", "Justin", "", 100, "Shopping"],
      [account, "2026-11-01", "Justin", "", 100, "Dining"],
      [other, "2026-12-01", "Justin", "", 100, "Dining"],
    ]) insert.run(id, date, merchant, description, amount, category, category, transfer);

    const filters = `month=2026-12&category=Dining&accountId=${account}`;
    const visible = await request(`transactions?${filters}&search=justin`);
    assert.equal(visible.transactions.length, 2);
    assert.deepEqual(visible.totals, { count: 2, inflows: 10.01, outflows: 25.12, net: -15.11 });
    const withHidden = await request(`transactions?${filters}&search=justin&includeHidden=true`);
    assert.equal(withHidden.transactions.length, 3);
    assert.deepEqual(withHidden.totals, { count: 3, inflows: 50.26, outflows: 25.12, net: 25.14 });
    const empty = await request(`transactions?${filters}&search=no-match`);
    assert.deepEqual(empty.totals, { count: 0, inflows: 0, outflows: 0, net: 0 });
    assert.deepEqual(await request("transactions?accountId=invalid", "GET", undefined, 400), { error: "Invalid ID." });
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id IN (?, ?)").run(account, other);
    db.prepare("DELETE FROM accounts WHERE id IN (?, ?)").run(account, other);
    db.close();
  }
});

test("pending activity includes purchases, transfers, card payments and rule-hidden rows across dates", async () => {
  const db = new Database(dbPath);
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Pending Test', 'Test', 'checking', 'plaid')`).run().lastInsertRowid;
  try {
    const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount,
      category, original_category, is_transfer, is_cc_payment, hidden_by_rule, is_pending, source)
      VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 'plaid')`);
    insert.run(account, "2026-12-02", "Purchase", 25, "Dining", "Dining", 0, 0, 0, 1);
    insert.run(account, "2026-11-02", "Transfer", -50, "Transfer", "Transfer", 1, 0, 0, 1);
    insert.run(account, "2026-10-02", "Card payment", 100, "Transfer", "Transfer", 0, 1, 0, 1);
    insert.run(account, "2026-09-02", "Rule-hidden charge", 5, "Shopping", "Shopping", 0, 0, 1, 1);
    insert.run(account, "2026-12-01", "Posted purchase", 10, "Dining", "Dining", 0, 0, 0, 0);

    const query = `accountId=${account}&pending=true`;
    const pending = await request(`transactions?${query}`);
    assert.deepEqual(pending.transactions.map(row => [row.merchant_name, row.is_pending]), [
      ["Purchase", 1], ["Transfer", 1], ["Card payment", 1], ["Rule-hidden charge", 1],
    ]);
    assert.deepEqual(pending.totals, { count: 4, inflows: 50, outflows: 130, net: -80 });
    assert.deepEqual((await request(`transactions?accountId=${account}`)).transactions.map(row => [row.merchant_name, row.is_pending]),
      [["Purchase", 1], ["Posted purchase", 0]]);
    assert.deepEqual((await request(`transactions?${query}&search=no-match`)).transactions, []);
    await request("transactions?pending=true&accountId=invalid", "GET", undefined, 400);

    const exported = await fetch(`${address}/api/export?type=transactions&format=json&${query}`);
    assert.equal(exported.status, 200);
    assert.deepEqual(await exported.json(), pending.transactions);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("Gas can be selected, assigned by a merchant rule, and reported in Overview", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Gas Test', 'Test', 'checking', 'test')`).run().lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category,
    original_category, source) VALUES (?, '2026-12-01', ?, '', ?, 'Shopping', ?, 'test')`);
  let ruleId;
  try {
    insert.run(account, "Warehouse Club", 40, "TRANSPORTATION_GAS");
    insert.run(account, "Test Gas Station", 20, "");
    insert.run(account, "Transit Ticket", 10, "TRANSPORTATION_PUBLIC_TRANSIT");
    insert.run(account, "Test Gas Utility", 25, "Utilities");
    insert.run(account, "Fuel Test Merchant", 30, "Shopping");
    const manual = insert.run(account, "Manual Category Test", 15, "Shopping").lastInsertRowid;

    const { rule } = await request("rules", "POST", { pattern: "Fuel Test Merchant", category: "Gas" });
    ruleId = rule.id;
    assert.equal(rule.category, "Gas");
    assert.equal((await request(`transactions/${manual}`, "PATCH", { category: "Gas" })).transaction.category, "Gas");
    const gas = await request("transactions?month=2026-12&category=gas");
    assert.deepEqual(gas.transactions.map(row => row.merchant_name),
      ["Manual Category Test", "Fuel Test Merchant", "Test Gas Station", "Warehouse Club"]);
    assert.deepEqual(gas.totals, { count: 4, inflows: 0, outflows: 105, net: -105 });
    assert.deepEqual((await request("transactions?category=Travel")).transactions.map(row => row.merchant_name), ["Transit Ticket"]);
    assert.deepEqual((await request("transactions?category=Utilities")).transactions.map(row => row.merchant_name), ["Test Gas Utility"]);
    const overview = await request("dashboard?month=2026-12");
    assert.equal(overview.spendByCategory.find(row => row.category === "Gas").current, 105);
    assert.deepEqual((await request("transactions?month=2026-11&category=Gas")).transactions, []);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    if (ruleId) db.prepare("DELETE FROM merchant_rules WHERE id=?").run(ruleId);
    db.close();
  }
});

test("Fitness works in transaction filters, edits, merchant rules and Overview", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Card', 'Apple', 'credit', 'apple_card')`).run().lastInsertRowid;
  try {
    const csvText = [
      "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
      "12/15/2026,Membership,Community Gym,Fitness,Purchase,125",
      "12/14/2026,Yoga,Yoga Test Merchant,Health,Purchase,30",
      "12/13/2026,Gym,Gym Test Merchant,Health,Purchase,45",
      "12/12/2026,Transfer,Community Gym, transfer ,Purchase,20",
      "12/11/2026,Reimbursement,Community Gym, iNcome ,Refund,30",
    ].join("\n");
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }), { imported: 5, skipped: 0, hidden: 1, skippedReasons: [] });
    const query = "transactions?month=2026-12";
    const gym = await request(`${query}&search=Community%20Gym&includeHidden=true`);
    assert.deepEqual(gym.transactions.map(row => [row.category, row.original_category, row.is_transfer]), [
      ["Fitness", "Fitness", 0],
      ["Transfer", "Transfer", 1],
      ["Income", "Income", 0],
    ]);
    const { transactions } = await request(`${query}&category=fitness`);
    assert.deepEqual(transactions.map(row => [row.merchant_name, row.category, row.is_recurring]), [
      ["Community Gym", "Fitness", 0],
    ]);
    const [yoga] = (await request(`${query}&search=Yoga`)).transactions;
    assert.equal((await request(`transactions/${yoga.id}`, "PATCH", { category: "Fitness" })).transaction.category, "Fitness");
    const { rule } = await request("rules", "POST", { pattern: "Gym Test Merchant", category: "Fitness" });
    assert.equal(rule.category, "Fitness");
    const overview = await request("dashboard?month=2026-12");
    assert.equal(overview.spendByCategory.find(row => row.category === "Fitness").current, 200);
    assert.deepEqual(overview.recurringSubscriptions, []);
    assert.deepEqual((await request("transactions?month=2026-11&category=Fitness")).transactions, []);
    assert.deepEqual(await request("transactions?category=fitnes", "GET", undefined, 400), { error: "Select a valid category." });
  } finally {
    db.prepare("DELETE FROM merchant_rules WHERE pattern='Gym Test Merchant'").run();
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("festival CSV charges flow through transaction filters, Overview, Budgets, and Events", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Card', 'Apple', 'credit', 'apple_card')`).run().lastInsertRowid;
  const hadBudgetSettings = db.prepare("SELECT 1 FROM budget_settings WHERE source='real'").get();
  let eventId;
  try {
    const csvText = [
      "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
      "12/15/2026,Tickets,Box Office,Festivals/Shows,Purchase,120",
      "12/14/2026,Show tickets,Theater Box Office,Festivals/Shows,Purchase,80",
      "12/13/2026,Food,Local Supermarket,Groceries,Purchase,30",
      "12/12/2026,Wallet,Ticket Vendor,Transfer,Purchase,20",
    ].join("\n");
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }), { imported: 4, skipped: 0, hidden: 1, skippedReasons: [] });
    const query = `transactions?month=2026-12&accountId=${account}&includeHidden=true`;
    const { transactions } = await request(`${query}&category=festivals%2Fshows`);
    assert.equal(transactions.length, 2);
    assert.equal(transactions[1].description, "Show tickets Purchase");
    assert.deepEqual(transactions.map(row => [row.category, row.uncategorized, row.is_recurring]), [
      ["Festivals/Shows", false, 0], ["Festivals/Shows", false, 0],
    ]);
    assert.deepEqual((await request(query)).transactions.slice(2).map(row => row.category), ["Groceries", "Transfer"]);
    const dashboard = await request("dashboard?month=2026-12");
    assert.equal(dashboard.spendByCategory.find(row => row.category === "Festivals/Shows").current, 200);
    const categoryBudget = { category: "Festivals/Shows", bucket: "flex", monthly_target: 300, rollover_enabled: false };
    const budget = await request("budgets", "PUT", { month: "2026-12", categories: [categoryBudget] });
    assert.equal(budget.lines.find(row => row.category === "Festivals/Shows").spent, 200);
    assert.equal(budget.lines.find(row => row.category === "Festivals/Shows").monthly_target, 300);
    ({ id: eventId } = await request("events", "POST", { name: "Festival weekend", demo: false }));
    assert.deepEqual((await request(`events/${eventId}`)).categories, []);
    await request(`events/${eventId}/transactions`, "PATCH", { action: "attach", ids: transactions.map(row => row.id) });
    assert.deepEqual((await request(`events/${eventId}`)).categories, [
      { category: "Festivals/Shows", grossSpend: 200, reimbursements: 0, netCost: 200 },
    ]);
    assert.deepEqual((await request("transactions?month=2026-11&category=festivals%2Fshows")).transactions, []);
    await request("transactions?category=festivals", "GET", undefined, 400);
  } finally {
    if (eventId) db.prepare("DELETE FROM events WHERE id=?").run(eventId);
    db.prepare("DELETE FROM category_budgets WHERE source='real' AND category='Festivals/Shows'").run();
    if (!hadBudgetSettings) db.prepare("DELETE FROM budget_settings WHERE source='real'").run();
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("incoming Venmo reimbursements credit spending categories before falling back to Income", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Reimbursement Venmo Test', 'Venmo', 'cash', 'venmo')`).run().lastInsertRowid;
  try {
    const csvText = [
      "ID,Datetime,Type,Status,Note,From,To,Amount (total),Category",
      "reimbursement-venmo-incoming,2026-12-17T10:00:00,Payment,Complete,Show tickets,Friend,Account Holder,+$80.00,Festivals/Shows",
      "reimbursement-venmo-outgoing,2026-12-16T10:00:00,Payment,Complete,Show tickets,Account Holder,Friend,-$120.00,Festivals/Shows",
      "reimbursement-venmo-dining,2026-12-15T10:00:00,Payment,Complete,Pizza,Friend,Account Holder,+$25.00,",
      "reimbursement-venmo-unclassified,2026-12-14T10:00:00,Payment,Complete,,Friend,Account Holder,+$15.00,",
      "reimbursement-venmo-explicit-income,2026-12-13T10:00:00,Payment,Complete,Show tickets,Friend,Account Holder,+$45.00,Income",
    ].join("\n");
    assert.deepEqual(await request("import/csv", "POST", { source: "venmo", csvText }), { imported: 5, skipped: 0, hidden: 0, skippedReasons: [] });
    const { transactions } = await request(`transactions?accountId=${account}`);
    assert.deepEqual(transactions.map(row => [row.amount, row.category, row.original_category]), [
      [-80, "Festivals/Shows", "Festivals/Shows"], [120, "Festivals/Shows", "Festivals/Shows"],
      [-25, "Dining", "Dining"], [-15, "Income", "Income"], [-45, "Income", "Income"],
    ]);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("Education CSV charges flow through transaction filters, Overview, Budgets, and Events", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Card', 'Apple', 'credit', 'apple_card')`).run().lastInsertRowid;
  let eventId;
  try {
    const csvText = [
      "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
      "12/15/2026,Course,Udemy React,Shopping,Purchase,50",
      "12/14/2026,Mastering Behavorial Interviews,Card Purchase,Subscriptions,Purchase,75",
      "12/13/2026,Offer,LinkedIn Ads,Shopping,Purchase,20",
    ].join("\n");
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }), { imported: 3, skipped: 0, hidden: 0, skippedReasons: [] });
    const query = `transactions?month=2026-12&accountId=${account}`;
    const { transactions } = await request(`${query}&category=education`);
    assert.deepEqual(transactions.map(row => [row.category, row.original_category, row.uncategorized, row.is_recurring]), [
      ["Education", "Education", false, 0], ["Education", "Education", false, 0],
    ]);
    assert.deepEqual((await request(query)).transactions.map(row => row.category), ["Education", "Education", "Shopping"]);
    assert.deepEqual((await request("transactions?month=2026-11&category=education")).transactions, []);
    assert.deepEqual(await request("transactions?category=educatio", "GET", undefined, 400), { error: "Select a valid category." });
    const dashboard = await request("dashboard?month=2026-12");
    assert.equal(dashboard.spendByCategory.find(row => row.category === "Education").current, 125);
    const budget = await request("budgets?month=2026-12");
    const education = budget.lines.find(row => row.category === "Education");
    assert.deepEqual([education.bucket, education.spent], ["flex", 125]);
    ({ id: eventId } = await request("events", "POST", { name: "Interview prep", demo: false }));
    assert.deepEqual((await request(`events/${eventId}`)).categories, []);
    await request(`events/${eventId}/transactions`, "PATCH", { action: "attach", ids: transactions.map(row => row.id) });
    assert.deepEqual((await request(`events/${eventId}`)).categories, [
      { category: "Education", grossSpend: 125, reimbursements: 0, netCost: 125 },
    ]);
  } finally {
    if (eventId) db.prepare("DELETE FROM events WHERE id=?").run(eventId);
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("Education migration reclassifies automatic purchases once and preserves manual overrides and rules", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Education Legacy Test', 'Test', 'credit', 'plaid')`).run().lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, original_merchant_name, description, amount, category, original_category,
     category_override, is_transfer, is_cc_payment, is_recurring, is_uncategorized, source)
    VALUES (?, '2026-11-15', ?, ?, ?, 50, ?, ?, ?, ?, ?, ?, ?, 'plaid')`);
  const rule = db.prepare("INSERT INTO merchant_rules (pattern, category, hide_from_spending) VALUES ('LeetCode', 'Shopping', 1)").run().lastInsertRowid;
  try {
    const insertRow = (...fields) => insert.run(account, ...fields).lastInsertRowid;
    const ids = [
      insertRow("Card Purchase", "HelloInterview", "", "Subscriptions", "Subscriptions", null, 0, 0, 1, 0),
      insertRow("Card Purchase", null, "ByteByteGo", "Shopping", "", null, 0, 0, 0, 1),
      insertRow("Udemy", null, "", "Travel", "GENERAL_MERCHANDISE", "Travel", 0, 0, 0, 0),
      insertRow("LeetCode", null, "", "Shopping", "GENERAL_MERCHANDISE", null, 0, 0, 0, 0),
      insertRow("LinkedIn Ads", null, "", "Shopping", "Shopping", null, 0, 0, 0, 0),
      insertRow("Coursera", null, "", "Transfer", "TRANSFER_OUT", null, 1, 0, 0, 0),
      insertRow("Udemy", null, "", "Transfer", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", null, 0, 1, 0, 0),
      insertRow("NeetCode", null, "", "Income", "INCOME_WAGES", null, 0, 0, 0, 0),
    ];
    await stopServer();
    db.pragma("user_version = 2");
    await startServer();
    const query = `transactions?accountId=${account}&includeHidden=true`;
    const { transactions } = await request(query);
    assert.ok(db.pragma("user_version", { simple: true }) >= 3);
    assert.deepEqual(ids.map(id => {
      const row = transactions.find(txn => txn.id === id);
      return [row.category, row.is_recurring, row.uncategorized, row.hidden_by_rule];
    }), [
      ["Education", 1, false, 0], ["Education", 0, false, 0], ["Travel", 0, false, 0], ["Shopping", 0, false, 1],
      ["Shopping", 0, false, 0], ["Transfer", 0, false, 0], ["Transfer", 0, false, 0], ["Income", 0, false, 0],
    ]);
    assert.equal(db.prepare("SELECT category_override FROM transactions WHERE id=?").pluck().get(ids[2]), "Travel");
    assert.equal(db.prepare("SELECT category FROM merchant_rules WHERE id=?").pluck().get(rule), "Shopping");

    const later = insertRow("NeetCode", null, "", "Shopping", "Shopping", null, 0, 0, 0, 0);
    await stopServer();
    await startServer();
    const restarted = (await request(query)).transactions;
    const migrated = restarted.find(row => row.id === ids[0]);
    assert.deepEqual([migrated.category, migrated.is_recurring], ["Education", 1]);
    assert.equal(restarted.find(row => row.id === later).category, "Shopping");
  } finally {
    db.prepare("DELETE FROM merchant_rules WHERE id=?").run(rule);
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("CSV import detects monthly Education subscriptions but not one-off courses", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Card', 'Apple', 'credit', 'apple_card')`).run().lastInsertRowid;
  try {
    const csvText = [
      "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
      "10/15/2026,Membership,LinkedIn Premium,Subscriptions,Purchase,40",
      "11/15/2026,Membership,LinkedIn Premium,Subscriptions,Purchase,40",
      "12/15/2026,Membership,LinkedIn Premium,Subscriptions,Purchase,40",
      "12/15/2026,React course,Udemy React,Shopping,Purchase,20",
    ].join("\n");
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }), { imported: 4, skipped: 0, hidden: 0, skippedReasons: [] });
    const { schedules, calendar } = await request("recurring?month=2027-01");
    const detected = schedules.filter(row => row.accountId === account);
    assert.deepEqual(detected.map(({ merchantName, category, kind, cadence }) => [merchantName, category, kind, cadence]), [
      ["LinkedIn Premium", "Education", "subscription", "monthly"],
    ]);
    assert.deepEqual(calendar.events.filter(row => row.id === detected[0].id).map(row => row.date), ["2027-01-15"]);
    const { transactions } = await request(`transactions?accountId=${account}&category=Education`);
    assert.equal(transactions.length, 4);
    assert.ok(transactions.every(row => row.is_recurring === 0));
  } finally {
    db.prepare("DELETE FROM recurring_schedules WHERE account_id=?").run(account);
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("Anthropic charges with generic Plaid category hints appear under AI", async () => {
  const db = new Database(join(dir, "test.db"));
  const { lastInsertRowid: account } = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Anthropic Test', 'Test', 'credit', 'plaid')`).run();
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, ?, 20, 'Shopping', ?, 'plaid')`);
  let rule;
  try {
    insert.run(account, "2026-12-12", "Anthropic", "Card purchase", "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE");
    insert.run(account, "2026-12-11", "Card purchase", "ANTHROPIC*CLAUDE", "Shopping");
    insert.run(account, "2026-12-10", "NotAnthropic", "Card purchase", "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE");
    ({ rule } = await request("rules", "POST", { pattern: "unrelated-merchant", category: "Dining" }));
    const { transactions, totals } = await request("transactions?category=AI&search=anthrop");
    assert.deepEqual(transactions.map(row => row.date), ["2026-12-12", "2026-12-11"]);
    assert.deepEqual(totals, { count: 2, inflows: 0, outflows: 40, net: -40 });
    assert.deepEqual((await request("transactions?category=Shopping&search=anthrop")).transactions.map(row => row.merchant_name), ["NotAnthropic"]);
    assert.deepEqual((await request("transactions?category=AI&search=no-match")).transactions, []);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
    if (rule) await request(`rules/${rule.id}`, "DELETE");
  }
});

test("opening an existing database backfills AI once without changing overrides or rules", async () => {
  const db = new Database(join(dir, "test.db"));
  const { lastInsertRowid: account } = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Anthropic Legacy Test', 'Test', 'credit', 'plaid')`).run();
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, category_override, source)
    VALUES (?, ?, ?, ?, 20, 'Shopping', ?, ?, ?)`);
  const { lastInsertRowid: rule } = db.prepare(`INSERT INTO merchant_rules (pattern, category, hide_from_spending)
    VALUES ('Anthropic Workspace', 'Utilities', 1)`).run();
  try {
    insert.run(account, "2026-11-15", "Anthropic", "", "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE", null, "plaid");
    insert.run(account, "2026-11-14", "Card purchase", "Anthropic / Claude", "Subscriptions", null, "apple_card");
    insert.run(account, "2026-11-13", "Anthropic Workspace", "", "Shopping", null, "plaid");
    insert.run(account, "2026-11-12", "Anthropic Workspace", "", "Shopping", "Dining", "plaid");
    insert.run(account, "2026-11-11", "NotAnthropic", "", "Shopping", null, "plaid");
    const originalMerchant = insert.run(account, "2026-11-10", "Card purchase", "", "", null, "plaid").lastInsertRowid;
    db.prepare("UPDATE transactions SET original_merchant_name='CURSOR, AI POWERED IDE', is_uncategorized=1 WHERE id=?").run(originalMerchant);
    const transfer = insert.run(account, "2026-11-09", "OpenAI", "", "TRANSFER_OUT", null, "plaid").lastInsertRowid;
    db.prepare("UPDATE transactions SET category='Transfer', is_transfer=1 WHERE id=?").run(transfer);
    const api = insert.run(account, "2026-11-09", "ChatGPT API", "", "Subscriptions", null, "plaid").lastInsertRowid;
    db.prepare("UPDATE transactions SET is_recurring=1 WHERE id=?").run(api);
    const alreadyAI = insert.run(account, "2026-11-08", "ChatGPT Plus", "", "Subscriptions", null, "plaid").lastInsertRowid;
    db.prepare("UPDATE transactions SET category='AI' WHERE id=?").run(alreadyAI);
    db.prepare("UPDATE transactions SET category='Dining', hidden_by_rule=1 WHERE account_id=? AND date='2026-11-12'").run(account);
    const query = "transactions?search=anthrop&includeHidden=true";
    const before = await request(query);
    assert.equal(before.transactions.length, 5);
    assert.deepEqual(before.transactions.map(row => row.category), ["Shopping", "Shopping", "Shopping", "Dining", "Shopping"]);

    await stopServer();
    db.pragma("user_version = 3");
    await startServer();
    const rows = await request(query);
    assert.equal(db.pragma("user_version", { simple: true }), 4);
    assert.deepEqual(rows.transactions.map(row => [row.category, row.original_category, row.is_recurring, row.hidden_by_rule]), [
      ["AI", "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE", 1, 0],
      ["AI", "Subscriptions", 1, 0],
      ["Utilities", "Shopping", 0, 1],
      ["Dining", "Shopping", 0, 1],
      ["Shopping", "Shopping", 0, 0],
    ]);
    assert.deepEqual((await request("transactions?category=AI&search=anthrop")).transactions.map(row => row.date),
      ["2026-11-15", "2026-11-14"]);
    assert.deepEqual(db.prepare("SELECT category, is_uncategorized FROM transactions WHERE id=?").get(originalMerchant),
      { category: "AI", is_uncategorized: 0 });
    assert.deepEqual(db.prepare("SELECT category, is_transfer FROM transactions WHERE id=?").get(transfer),
      { category: "Transfer", is_transfer: 1 });
    assert.deepEqual(db.prepare("SELECT category, is_recurring FROM transactions WHERE id=?").get(api),
      { category: "AI", is_recurring: 0 });
    assert.deepEqual(db.prepare("SELECT category, is_recurring FROM transactions WHERE id=?").get(alreadyAI),
      { category: "AI", is_recurring: 1 });
    assert.equal(db.prepare("SELECT category_override FROM transactions WHERE account_id=? AND date='2026-11-12'").get(account).category_override, "Dining");
    assert.deepEqual((await request("rules")).rules.map(({ id, pattern, category, hide_from_spending }) =>
      [id, pattern, category, hide_from_spending]), [[rule, "Anthropic Workspace", "Utilities", 1]]);

    const later = insert.run(account, "2026-11-08", "Suno", "", "Shopping", null, "plaid").lastInsertRowid;
    await stopServer();
    await startServer();
    assert.deepEqual(await request(query), rows);
    assert.equal(db.prepare("SELECT category FROM transactions WHERE id=?").pluck().get(later), "Shopping");
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.prepare("DELETE FROM merchant_rules WHERE id=?").run(rule);
    db.close();
  }
});

test("CSV AI imports appear in transaction filters, Overview, and Budgets", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Card', 'Apple', 'credit', 'apple_card')`).run().lastInsertRowid;
  const hadBudgetSettings = db.prepare("SELECT 1 FROM budget_settings WHERE source='real'").get();
  const csvText = [
    "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
    "12/12/2026,Usage charge,OpenAI,Software,Purchase,23",
    "12/13/2026,Claude Code,Card purchase,Shopping,Purchase,20",
    "12/14/2026,Purchase,Cursor Electronics,Shopping,Purchase,9",
    "12/15/2026,Payment received,OpenAI,Payment,Payment,-43",
    "12/16/2026,Purchase,Replicate Credit,Shopping,Purchase,10",
    "12/17/2026,Credit Card Purchase,ChatGPT Plus,Shopping,Purchase,21",
  ].join("\n");
  try {
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }),
      { imported: 6, skipped: 0, hidden: 1, skippedReasons: [] });
    const { transactions } = await request("transactions?category=AI&month=2026-12");
    assert.deepEqual(transactions.map(row => [row.merchant_name, row.original_category]),
      [["ChatGPT Plus", "AI"], ["Replicate Credit", "AI"], ["Card purchase", "AI"], ["OpenAI", "AI"]]);
    const overview = await request("dashboard?month=2026-12");
    assert.equal(overview.spendByCategory.find(row => row.category === "AI").current, 74);
    assert.deepEqual(overview.recurringSubscriptions, [
      { merchant: "ChatGPT Plus", category: "AI", amount: 21, date: "2026-12-17" },
      { merchant: "Card purchase", category: "AI", amount: 20, date: "2026-12-13" },
    ]);
    const budgets = await request("budgets?month=2026-12");
    assert.equal(budgets.lines.find(row => row.category === "AI").spent, 74);
    const ai = { category: "AI", bucket: "fixed", monthly_target: 60, rollover_enabled: false };
    const saved = await request("budgets", "PUT", { month: "2026-12", categories: [ai] });
    assert.equal(saved.lines.find(row => row.category === "AI").remaining, -14);
  } finally {
    db.prepare("DELETE FROM category_budgets WHERE source='real' AND category='AI'").run();
    if (!hadBudgetSettings) db.prepare("DELETE FROM budget_settings WHERE source='real'").run();
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("category detection distinguishes utility bills from Shell fuel purchases", async () => {
  const source = readFileSync(new URL("../src/lib/categories.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
  const { detectCategory } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  const utilityHint = "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY";
  assert.equal(detectCategory("Shell Energy", 120, utilityHint), "Utilities");
  assert.equal(detectCategory("Shell #123", 120, utilityHint), "Utilities");
  assert.equal(detectCategory("Shell Energy", 120), "Utilities");
  assert.equal(detectCategory("Shell #123", 40), "Gas");
});

test("opening an existing database backfills named gas stations without changing utilities, overrides or rules", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Gas Legacy Test', 'Test', 'credit', 'plaid')`).run().lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount,
    category, original_category, category_override, is_transfer, is_cc_payment, source)
    VALUES (?, '2026-11-15', ?, ?, 20, ?, ?, ?, ?, ?, 'plaid')`);
  const rule = db.prepare(`INSERT INTO merchant_rules (pattern, category, hide_from_spending)
    VALUES ('Chevron Food Mart', 'Groceries', 1)`).run().lastInsertRowid;
  try {
    const gas = ["G&M Oil #105", "g & m oil", "Chevron #2", "ARCO AM/PM", "Shell Service", "Test Fuel Station", "Warehouse Club"];
    for (const merchant of gas) {
      insert.run(account, merchant, "", "Travel", merchant === "Warehouse Club" ? "TRANSPORTATION_GAS" : "Travel", null, 0, 0);
    }
    insert.run(account, "Shellfish Market", "", "Shopping", "Shopping", null, 0, 0);
    insert.run(account, "Marcos Pizza", "", "Dining", "Dining", null, 0, 0);
    insert.run(account, "Shell Manual", "", "Dining", "Travel", "Dining", 0, 0);
    insert.run(account, "Chevron Food Mart", "", "Groceries", "Travel", null, 0, 0);
    insert.run(account, "Shell Transfer", "", "Transfer", "Travel", null, 1, 0);
    insert.run(account, "Chevron Credit Card Payment", "", "Transfer", "Travel", null, 0, 1);
    insert.run(account, "Shell Energy", "", "Utilities", "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", null, 0, 0);
    insert.run(account, "Shell Utility Provider", "", "Utilities", "Travel", null, 0, 0);
    insert.run(account, "Shell Energy Bill", "", "Shopping", "Shopping", null, 0, 0);
    const query = `transactions?accountId=${account}`;
    assert.deepEqual((await request(`${query}&category=Gas`)).transactions, []);

    await stopServer();
    await startServer();
    const backfilled = await request(`${query}&category=Gas`);
    assert.deepEqual(backfilled.transactions.map(row => row.merchant_name), gas.reverse());
    assert.ok(backfilled.transactions.every(row => row.original_category === "Gas"));
    assert.equal((await request("dashboard?month=2026-11")).spendByCategory.find(row => row.category === "Gas").current, 140);
    const all = await request(`${query}&includeHidden=true`);
    assert.deepEqual(all.transactions.filter(row => row.category !== "Gas")
      .map(row => [row.merchant_name, row.category, row.original_category, row.hidden_by_rule]), [
      ["Shell Energy Bill", "Shopping", "Shopping", 0],
      ["Shell Utility Provider", "Utilities", "Travel", 0],
      ["Shell Energy", "Utilities", "RENT_AND_UTILITIES_GAS_AND_ELECTRICITY", 0],
      ["Chevron Credit Card Payment", "Transfer", "Travel", 0],
      ["Shell Transfer", "Transfer", "Travel", 0],
      ["Chevron Food Mart", "Groceries", "Gas", 1],
      ["Shell Manual", "Dining", "Travel", 0],
      ["Marcos Pizza", "Dining", "Dining", 0],
      ["Shellfish Market", "Shopping", "Shopping", 0],
    ]);
    assert.equal(db.prepare("SELECT category_override FROM transactions WHERE account_id=? AND merchant_name='Shell Manual'")
      .get(account).category_override, "Dining");
    assert.deepEqual((await request("rules")).rules.map(({ id, pattern, category, hide_from_spending }) =>
      [id, pattern, category, hide_from_spending]), [[rule, "Chevron Food Mart", "Groceries", 1]]);

    await stopServer();
    await startServer();
    assert.deepEqual(await request(`${query}&includeHidden=true`), all);

    const newCharge = insert.run(account, "Card purchase", "Paid at Shell #123", "Shopping", "Shopping", null, 0, 0).lastInsertRowid;
    assert.equal((await request(`transactions/${newCharge}`, "PATCH", { category: null })).transaction.category, "Gas");
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.prepare("DELETE FROM merchant_rules WHERE id=?").run(rule);
    db.close();
  }
});

test("only Apple retail merchant names normalize to Apple Store", async () => {
  const source = readFileSync(new URL("../src/lib/merchants.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
  const { normalizeMerchantName } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  for (const name of [
    "Apple Store #r050 100 Market St (return)",
    "Apple.com/us One Apple Park Way Cupertino 95014 Ca Usa (return)",
    "Apple Retail Downtown", "Apple Store", "APPLE STORE #R123", "Apple.com/us", "APPLE.COM/US", "Apple Retail Cupertino",
  ]) assert.equal(normalizeMerchantName(name), "Apple Store", name);
  for (const name of [
    "", "Apple Services", "Apple.com/bill", "APPLE.COM/BILL", "Apple Cash", "Apple Card", "Apple Pay",
    "Apple Music", "Apple TV+", "Apple One", "AppleCare", "Applebee's", "Snapple", "Pineapple", "Apple.com/usa",
  ]) assert.equal(normalizeMerchantName(name), name);
});

test("DB open normalizes Apple returns for Top Merchants without losing original-name rules", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Merchant Legacy Test', 'Test', 'credit', 'plaid')`).run().lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, hidden_by_rule, source)
    VALUES (?, '2024-11-15', ?, 'Card transaction', ?, ?, ?, ?, 'plaid')`);
  const { rule } = await request("rules", "POST", { pattern: "Apple Retail Downtown", category: "Utilities", hide_from_spending: true });
  const refund = "Apple.com/us One Apple Park Way Cupertino 95014 Ca Usa (return)";
  const query = `transactions?accountId=${account}&includeHidden=true`;
  let canonicalRule;
  try {
    insert.run(account, "APPLE STORE #R123", 1400, "Shopping", "Shopping", 0);
    insert.run(account, refund, -1100, "Shopping", "Shopping", 0);
    insert.run(account, "Apple Retail Downtown", 250, "Utilities", "Shopping", 1);
    insert.run(account, "Apple.com/bill", 15, "Subscriptions", "Subscriptions", 0);
    insert.run(account, "Apple Services", 10, "Subscriptions", "Subscriptions", 0);
    assert.equal((await request(query)).transactions[3].merchant_name, refund);

    await stopServer();
    db.exec("ALTER TABLE transactions DROP COLUMN original_merchant_name");
    await startServer();
    const normalized = await request(query);
    assert.deepEqual(normalized.transactions.map(row => [row.merchant_name, row.category, row.hidden_by_rule]), [
      ["Apple Services", "Subscriptions", 0],
      ["Apple.com/bill", "Subscriptions", 0],
      ["Apple Store", "Utilities", 1],
      ["Apple Store", "Shopping", 0],
      ["Apple Store", "Shopping", 0],
    ]);
    assert.deepEqual((await request("dashboard?month=2024-11")).topMerchants, [
      { merchant: "Apple Store", amount: 300, count: 2 },
      { merchant: "Apple.com/bill", amount: 15, count: 1 },
      { merchant: "Apple Services", amount: 10, count: 1 },
    ]);
    assert.deepEqual((await request(`${query}&search=One%20Apple%20Park%20Way`)).transactions, [normalized.transactions[3]]);
    const aliases = db.prepare("SELECT original_merchant_name FROM transactions WHERE account_id=? ORDER BY id");
    const originalNames = aliases.pluck().all(account);
    assert.deepEqual(originalNames, ["APPLE STORE #R123", refund, "Apple Retail Downtown", null, null]);

    await stopServer();
    await startServer();
    assert.deepEqual(await request(query), normalized);
    assert.deepEqual(aliases.all(account), originalNames);
    assert.deepEqual((await request("rules")).rules, [rule]);
    ({ rule: canonicalRule } = await request("rules", "POST", { pattern: "Apple Store", category: "Dining" }));
    const reclassified = await request(query);
    assert.deepEqual(reclassified.transactions.slice(0, 3), normalized.transactions.slice(0, 3));
    assert.deepEqual(reclassified.transactions.slice(3).map(row => row.category), ["Dining", "Dining"]);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.prepare("DELETE FROM merchant_rules WHERE id IN (?, ?)").run(rule.id, canonicalRule?.id ?? rule.id);
    db.close();
  }
});

test("DB open applies an existing Apple Store hide rule to newly normalized merchants", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Apple Store Hide Rule Test', 'Test', 'credit', 'plaid')`).run().lastInsertRowid;
  const { rule } = await request("rules", "POST", { pattern: "Apple Store", category: "Utilities", hide_from_spending: true });
  try {
    const insert = db.prepare(`INSERT INTO transactions
      (account_id, date, merchant_name, description, amount, category, original_category, category_override, source)
      VALUES (?, '2024-11-15', 'Apple Retail Downtown', '', 120, ?, 'Shopping', ?, 'plaid')`);
    insert.run(account, "Shopping", null);
    insert.run(account, "Dining", "Dining");
    const query = `transactions?accountId=${account}`;
    assert.equal((await request(query)).transactions.length, 2);

    await stopServer();
    await startServer();
    assert.deepEqual((await request(query)).transactions, []);
    const { transactions } = await request(`${query}&includeHidden=true`);
    assert.deepEqual(transactions.map(row => [row.merchant_name, row.category, row.hidden_by_rule]), [
      ["Apple Store", "Dining", 1],
      ["Apple Store", "Utilities", 1],
    ]);
    assert.deepEqual((await request("dashboard?month=2024-11")).topMerchants, []);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.prepare("DELETE FROM merchant_rules WHERE id=?").run(rule.id);
    db.close();
  }
});

test("generic CREDIT CARD accounts are named by their matched card and last four digits", async () => {
  const db = new Database(join(dir, "test.db"));
  const insert = db.prepare(`INSERT INTO accounts (name, institution, type, mask, card_id, source)
    VALUES ('CREDIT CARD', 'Chase', 'credit', ?, (SELECT id FROM credit_cards WHERE slug=?), 'demo')`);
  const ids = [["1111", "chase-freedom-flex"], ["2222", null], [null, null]].map(row => insert.run(...row).lastInsertRowid);
  try {
    db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
      VALUES (?, '2026-12-12', 'Generic Card Test', '', 1, 'Dining', 'Dining', 'demo')`).run(ids[0]);
    const { accounts, transactions } = await request("transactions?search=Generic%20Card%20Test");
    assert.deepEqual(ids.map(id => accounts.find(row => row.id === id).label),
      ["Chase Freedom Flex •••• 1111", "CREDIT CARD •••• 2222 · Chase", "CREDIT CARD · Chase"]);
    assert.equal(transactions[0].account_name, "Chase Freedom Flex •••• 1111");
    const { liabilities } = await request("net-worth");
    assert.equal(liabilities.find(row => row.id === ids[0]).name, "Chase Freedom Flex");
  } finally {
    db.prepare("DELETE FROM transactions WHERE merchant_name='Generic Card Test'").run();
    for (const id of ids) db.prepare("DELETE FROM accounts WHERE id=?").run(id);
    db.close();
  }
});

test("transaction and dashboard ranges use the latest scoped month and respect the same boundaries", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Range Test', 'Test', 'checking', 'test')`).run().lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category,
    original_category, hidden_by_rule, source) VALUES (?, ?, ?, '', 10, ?, ?, ?, 'test')`);
  const dates = ["2026-03-31", "2026-02-28", "2026-01-01", "2025-12-31", "2025-10-01", "2025-09-30", "2025-04-01", "2025-03-31"];
  try {
    const empty = await request("transactions?range=year");
    assert.equal(empty.demo, false);
    assert.deepEqual(empty.transactions, []);
    const emptyOverview = await request("dashboard?range=all");
    assert.equal(emptyOverview.demo, false);
    assert.deepEqual(emptyOverview.availableMonths, []);
    assert.equal(emptyOverview.kpis.spending, 0);
    assert.equal(emptyOverview.hidden.count, 0);
    assert.deepEqual(emptyOverview.topMerchants, []);
    assert.deepEqual(emptyOverview.recurringSubscriptions, []);
    dates.forEach((date, index) => {
      const category = index === 1 ? "Shopping" : "Dining";
      insert.run(account, date, "Range Test", category, category, Number(index === 0));
    });
    db.prepare("UPDATE transactions SET is_recurring = 1 WHERE account_id = ? AND date IN (?, ?)").run(account, dates[2], dates[7]);
    for (const [range, count] of [["quarter", 3], ["half-year", 5], ["year", 7], ["all", 8]]) {
      const result = await request(`transactions?range=${range}&includeHidden=true`);
      assert.deepEqual(result.transactions.map(row => row.date), dates.slice(0, count));
    }
    const filters = `range=quarter&category=Dining&accountId=${account}&search=Range%20Test`;
    assert.deepEqual((await request(`transactions?${filters}`)).transactions.map(row => row.date), [dates[2]]);
    assert.deepEqual((await request(`transactions?${filters}&includeHidden=true`)).transactions.map(row => row.date), [dates[0], dates[2]]);
    for (const query of ["range=weekly", "range=", "range=all&month=2026-03"]) {
      await request(`transactions?${query}`, "GET", undefined, 400);
      await request(`dashboard?${query}`, "GET", undefined, 400);
    }
    for (const [range, count, months, start, prior, average, recurring] of [
      ["quarter", 3, 3, "2026-01", 20, 13.33, 10],
      ["half-year", 5, 6, "2025-10", 20, 10, 10],
      ["year", 7, 12, "2025-04", 10, 3.33, 10],
      ["all", 8, 13, "2025-03", 0, 0, 20],
    ]) {
      const overview = await request(`dashboard?range=${range}`);
      assert.equal(overview.range, range);
      assert.equal(overview.month, "2026-03");
      assert.equal(overview.kpis.spending, 10 * (count - 1));
      assert.equal(overview.kpis.previousPeriodSpending, prior);
      assert.equal(overview.kpis.priorPeriodsAverage, average);
      assert.equal(overview.hidden.count, 1);
      assert.deepEqual(overview.topMerchants, [{ merchant: "Range Test", amount: 10 * (count - 1), count: count - 1 }]);
      assert.equal(overview.recurringSubscriptions[0].amount, recurring);
      assert.deepEqual(overview.spendByCategory.find(row => row.category === "Dining"), {
        category: "Dining", current: 10 * (count - 2), previousPeriod: prior, priorPeriodsAverage: average,
      });
      const { monthly, daily } = overview.spendOverTime;
      assert.equal(monthly.length, months);
      assert.equal(monthly[0].month, start);
      assert.equal(daily[0].date, `${start}-01`);
      assert.equal(daily.at(-1).date, dates[0]);
      assert.equal(monthly.reduce((sum, row) => sum + row.spending, 0), overview.kpis.spending);
      assert.equal(daily.reduce((sum, row) => sum + row.spending, 0), overview.kpis.spending);
    }
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("calendar years filter both tabs from January 1 through December 31", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Calendar Test', 'Test', 'checking', 'test')`).run().lastInsertRowid;
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category,
    original_category, is_recurring, hidden_by_rule, source) VALUES (?, ?, 'Calendar Test', '', ?, ?, ?, ?, ?, 'test')`);
  try {
    for (const [date, amount, category, recurring = 0, hidden = 0] of [
      ["2023-12-31", 30, "Dining"],
      ["2024-01-01", 10, "Dining"],
      ["2024-02-29", 5, "Dining"],
      ["2024-12-31", 20, "Subscriptions", 1],
      ["2024-12-31", 90, "Dining", 0, 1],
      ["2025-01-01", 300, "Dining"],
    ]) insert.run(account, date, amount, category, category, recurring, hidden);

    const overview = await request("dashboard?year=2024");
    assert.equal(overview.year, "2024");
    assert.equal(overview.range, null);
    assert.equal(overview.kpis.spending, 35);
    assert.equal(overview.kpis.previousPeriodSpending, 30);
    assert.equal(overview.kpis.priorPeriodsAverage, 10);
    assert.equal(overview.hidden.count, 1);
    assert.deepEqual(overview.topMerchants, [{ merchant: "Calendar Test", amount: 35, count: 3 }]);
    assert.equal(overview.recurringSubscriptions[0].amount, 20);
    assert.deepEqual(overview.spendByCategory.find(row => row.category === "Dining"),
      { category: "Dining", current: 15, previousPeriod: 30, priorPeriodsAverage: 10 });
    const { monthly, daily } = overview.spendOverTime;
    assert.deepEqual([monthly.length, monthly[0].month, monthly.at(-1).month], [12, "2024-01", "2024-12"]);
    assert.deepEqual([daily.length, daily[0].date, daily.at(-1).date], [366, "2024-01-01", "2024-12-31"]);
    assert.equal(daily.find(row => row.date === "2024-02-29").spending, 5);

    const { transactions } = await request("transactions?year=2024");
    assert.deepEqual(transactions.map(row => row.date), ["2024-12-31", "2024-02-29", "2024-01-01"]);
    assert.equal(transactions.reduce((sum, row) => sum + row.amount, 0), overview.kpis.spending);
    const dining = await request("transactions?year=2024&category=Dining");
    assert.deepEqual(dining.transactions.map(row => row.date), ["2024-02-29", "2024-01-01"]);

    const empty = await request("dashboard?year=2022");
    assert.equal(empty.kpis.spending, 0);
    assert.deepEqual(empty.topMerchants, []);
    assert.deepEqual((await request("transactions?year=2022")).transactions, []);
    for (const path of ["dashboard", "transactions"]) {
      for (const query of ["year=", "year=24", "year=2024-01", "year=2024&month=2024-01", "year=2024&range=year"]) {
        await request(`${path}?${query}`, "GET", undefined, 400);
      }
    }
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("rules classify matching merchants, preserve overrides, and can be removed", async () => {
  assert.deepEqual((await request("rules")).rules, []);
  const find = () => request("transactions?search=Ramen&includeHidden=1");
  const id = (await find()).transactions[0].id;
  const edited = await request(`transactions/${id}`, "PATCH", { category: "Shopping", createRule: true });
  assert.equal(edited.transaction.category, "Shopping");
  assert.equal((await find()).transactions.filter(row => row.category === "Shopping").length, 4);
  const [rule] = (await request("rules")).rules;
  await request(`rules/${rule.id}`, "DELETE");
  assert.equal((await find()).transactions.filter(row => row.category === "Shopping").length, 1);
  const posted = await request("rules", "POST", { pattern: "ramen", category: "Dining", hide_from_spending: true });
  assert.equal(posted.rule.hide_from_spending, 1);
  assert.deepEqual((await request("transactions?search=Ramen")).transactions, []);
  await request("rules", "POST", { category: "Shopping" }, 400);
  await request(`transactions/${id}`, "PATCH", { category: "Unknown" }, 400);
  await request("transactions/99999", "PATCH", { category: "Shopping" }, 404);
  await request(`rules/${posted.rule.id}`, "DELETE");
  await request(`rules/${posted.rule.id}`, "DELETE", undefined, 404);
});

test("built-in cards expose their earning rules, credit terms and perks", async () => {
  const { cards, catalog } = await request("cards");
  const expected = {
    "amex-gold": [1, { Dining: 4, Groceries: 4 }, { Airlines: 3 }, 4],
    "chase-sapphire-reserve": [1, { Dining: 3 }, { "Chase Travel": 8, Lyft: 5, Airlines: 4, Hotel: 4 }, 4],
    "chase-freedom-flex": [1, { Dining: 3 }, { "Chase Travel": 5, CVS: 3, Walgreens: 3 }, 4],
    "chase-freedom-unlimited": [1.5, { Dining: 3 }, { "Chase Travel": 5, CVS: 3, Walgreens: 3 }, 2],
    "capital-one-quicksilver": [1.5, {}, { "Capital One Entertainment": 5 }, 3],
    "apple-card": [1, {}, { "Apple Store": 3, "Apple Pay": 2 }, 3],
    "chase-amazon-prime": [1, { Dining: 2, Gas: 2 }, { Amazon: 5, "Whole Foods": 5, "Chase Travel": 5, "Prime Video": 5, Transit: 2 }, 3],
  };
  const credits = {
    "amex-gold": [["Uber Cash", 120, "Monthly"], ["Dining Credit", 120, "Monthly"], ["Resy", 100, "Semiannual"], ["Dunkin’", 84, "Monthly"]],
    "chase-sapphire-reserve": [
      ["Annual Travel Credit", 300, "Annual"], ["The Edit (eligible stays)", 500, "Annual"], ["Exclusive Tables dining", 300, "Semiannual"],
      ["StubHub & Viagogo", 300, "Semiannual"], ["DoorDash promos", 420, "Monthly"], ["DashPass membership", 120, "Annual"],
      ["Apple TV+ & Apple Music", 324, "Annual"], ["Lyft ride credits", 120, "Monthly"], ["Peloton membership", 120, "Monthly"],
      ["Global Entry / TSA PreCheck / NEXUS", 120, "Every 4 years"],
    ],
  };
  assert.deepEqual(cards.map(card => card.slug).sort(), ["amex-gold", "apple-card", "chase-freedom-flex", "chase-sapphire-reserve"]);
  assert.equal(catalog.length, 16);
  assert.equal(new Set(catalog.map(card => card.slug)).size, catalog.length);
  assert.deepEqual(catalog.filter(card => Object.hasOwn(expected, card.slug)).map(card => card.slug).sort(), Object.keys(expected).sort());
  for (const card of catalog.filter(card => Object.hasOwn(expected, card.slug))) {
    const [base, categories, merchantRates, perkCount] = expected[card.slug];
    assert.equal(card.earning_rules.base, base, card.slug);
    assert.deepEqual(card.earning_rules.categories ?? {}, categories, card.slug);
    assert.deepEqual(Object.fromEntries(card.earning_rules.merchantRates.map(({ pattern, rate }) => [pattern, rate])), merchantRates, card.slug);
    assert.equal(card.perks.length, perkCount, card.slug);
    assert.ok(card.perks.every(({ name, category, detail }) => name && category && detail), card.slug);
    assert.deepEqual(card.statement_credits.map(({ name, amount, cadence }) => [name, amount, cadence]), credits[card.slug] ?? [], card.slug);
    assert.ok(card.statement_credits.every(({ notes, used }) => notes && used === 0), card.slug);
  }
});

test("updating statement credit usage preserves optional terms and rejects invalid terms", async () => {
  const { cards } = await request("cards");
  const gold = cards.find(card => card.slug === "amex-gold");
  const path = `cards/${gold.id}`;
  const [uber, ...rest] = gold.statement_credits;
  const { card } = await request(path, "PATCH", {
    statement_credits_json: [{ name: uber.name, amount: uber.amount, used: 5 }, ...rest],
  });
  assert.deepEqual(card.statement_credits, [{ ...uber, used: 5 }, ...rest]);
  for (const [field, max] of [["cadence", 40], ["notes", 240]]) {
    for (const invalid of [42, "x".repeat(max + 1)]) {
      const error = await request(path, "PATCH", { statement_credits_json: [{ ...uber, [field]: invalid }, ...rest] }, 400);
      assert.match(error.error, new RegExp(`Credit ${field} must be a string of up to ${max} characters`));
    }
  }
  const saved = (await request("cards")).cards.find(({ id }) => id === gold.id);
  assert.deepEqual(saved.statement_credits, card.statement_credits);
});

test("reward estimates, valuations, quarterly categories and credit tracking update", async () => {
  const report = await request("cards");
  assert.equal(report.cards.length, 4);
  assert.ok(report.recommendations.length > 4);
  const flex = report.cards.find(card => card.slug === "chase-freedom-flex");
  assert.equal(flex.quarterly_category, "Shopping");
  const { card } = await request(`cards/${flex.id}`, "PATCH", {
    quarterly_category: "Health", manual_points_balance: 100, cpp_cents: 1.5,
    statement_credits_json: [{ name: "Example", amount: 10, used: 3 }],
  });
  assert.notEqual(card.estimated_points, flex.estimated_points);
  assert.equal(flex.cppIsDefault, true);
  assert.equal(card.cppIsDefault, false);
  assert.equal(card.manual_value, 1.5);
  assert.equal(card.statement_credits[0].used, 3);
  await request(`cards/${flex.id}`, "PATCH", { cpp_cents: -1 }, 400);
  await request(`cards/${flex.id}`, "PATCH", { quarterly_category: "Income" }, 400);
  await request("cards/99999", "PATCH", { cpp_cents: 2 }, 404);
});

test("which-card rules are sourced and category overrides persist, merge and reset", async () => {
  const path = "cards/overrides";
  const report = await request("cards");
  const gold = report.cards.find(card => card.slug === "amex-gold");
  assert.equal(gold.categoryRules.Hotels.rate, 5);
  assert.equal(gold.categoryRules.Dining.capAmount, 50000);
  const flex = report.cards.find(card => card.slug === "chase-freedom-flex");
  assert.equal(flex.categoryRules.Drugstore.rotatingQuarterly, true);
  for (const card of report.cards) {
    assert.equal(Object.keys(card.categoryRules).length, 14);
    assert.ok(Object.values(card.categoryRules).every(rule => rule.sourceUrl.startsWith("https://") && rule.lastVerified === "2026-12-23"));
  }
  assert.deepEqual(report.ruleOverrides, []);
  const key = { card_id: gold.id, category: "Dining" };
  for (const fields of [{ rate: -1 }, { cap_amount: "500" }, { cap_period: "weekly" }, { fallback_rate: -1 },
    { is_activated: 2 }, { is_capped: "false" }, { category: "Health", rate: 2 }, { card_id: "1", rate: 2 }, {}]) {
    await request(path, "PATCH", { ...key, ...fields }, 400);
  }
  await request(path, "PATCH", { ...key, card_id: 99999, rate: 2 }, 404);
  const seed = gold.categoryRules.Dining;
  const { ruleOverride } = await request(path, "PATCH", { ...key, rate: 5.5, cap_amount: 1200, cap_period: "monthly", fallback_rate: 1.5 });
  assert.equal(ruleOverride.rate, 5.5);
  assert.deepEqual((await request("cards")).ruleOverrides, [ruleOverride]);
  const { ruleOverride: updated } = await request(path, "PATCH", { ...key, is_activated: true, is_capped: true });
  assert.equal(updated.is_activated, 1);
  assert.equal(updated.is_capped, 1);
  assert.equal(updated.cap_amount, 1200);
  assert.equal(updated.cap_period, "monthly");
  assert.equal(updated.fallback_rate, 1.5);
  assert.deepEqual((await request("cards")).ruleOverrides, [updated]);
  const { ruleOverride: clearedCap } = await request(path, "PATCH", { ...key, cap_amount: null });
  assert.equal(clearedCap.cap_amount, 0);
  assert.deepEqual((await request("cards")).ruleOverrides, [clearedCap]);
  const { ruleOverride: afterClear } = await request(path, "PATCH", { ...key, is_capped: false });
  assert.equal(afterClear.cap_amount, 0);
  await request(path, "DELETE", { ...key, category: "Invalid" }, 400);
  assert.deepEqual(await request(path, "DELETE", key), { deleted: true });
  assert.deepEqual(await request(path, "DELETE", key), { deleted: false });
  const reset = await request("cards");
  assert.deepEqual(reset.ruleOverrides, []);
  assert.deepEqual(reset.cards.find(({ id }) => id === gold.id).categoryRules.Dining, seed);
});

test("which-card cap estimates use spend from the active data scope and current period", async () => {
  const report = await request("cards");
  const { id: card } = report.cards.find(row => row.slug === "amex-gold");
  const db = new Database(join(dir, "test.db"));
  const addAccount = db.prepare("INSERT INTO accounts (name, institution, type, source, card_id) VALUES ('Cap test', 'Test', 'credit', ?, ?)");
  const demo = addAccount.run("demo", card).lastInsertRowid;
  const fixtureDate = new Date().toISOString().slice(0, 10);
  const lastYear = Number(fixtureDate.slice(0, 4)) - 1;
  const spend = db.prepare(`INSERT INTO transactions
    (account_id, card_id, date, merchant_name, description, amount, category, original_category, source, hidden_by_rule)
    VALUES (?, ?, ?, 'Cap test', '', ?, 'Groceries', 'Groceries', ?, ?)`);
  let live;
  try {
    spend.run(demo, card, fixtureDate, 321, "demo", 0);
    spend.run(demo, card, fixtureDate, 999, "demo", 1);
    spend.run(demo, card, `${lastYear}-12-31`, 999, "demo", 0);
    const estimate = (await request("cards")).estimatedCategorySpend[card].Groceries;
    for (const period of ["annual", "quarterly", "monthly"]) {
      assert.equal(estimate[period], (report.estimatedCategorySpend[card]?.Groceries?.[period] ?? 0) + 321);
    }
    live = addAccount.run("csv", card).lastInsertRowid;
    spend.run(live, card, fixtureDate, 123, "csv", 0);
    const scoped = await request("cards");
    assert.equal(scoped.demo, false);
    assert.deepEqual(scoped.estimatedCategorySpend[card].Groceries, { annual: 123, quarterly: 123, monthly: 123 });
  } finally {
    for (const account of [demo, live]) if (account) {
      db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
      db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    }
    db.close();
  }
});

test("recorded travel credit expiry persists and can be cleared without changing usage", async () => {
  const reserve = (await request("cards")).cards.find(card => card.slug === "chase-sapphire-reserve");
  const credit = reserve.statement_credits.find(row => row.name === "Annual Travel Credit");
  const path = `cards/${reserve.id}`;
  const withExpiry = expiresOn => reserve.statement_credits.map(row => row.name === credit.name ? { ...row, expiresOn } : row);
  await request(path, "PATCH", { statement_credits_json: withExpiry("2027-02-29") }, 400);
  await request(path, "PATCH", { statement_credits_json: withExpiry("2026-12-31") });
  const saved = (await request("cards")).cards.find(card => card.id === reserve.id).credits.find(row => row.name === credit.name);
  assert.equal(saved.expiresOn, "2026-12-31");
  assert.equal(saved.merchantSpecific, false);
  assert.ok(saved.categories.includes("Flights"));
  const { card } = await request(path, "PATCH", { statement_credits_json: withExpiry(null) });
  assert.deepEqual(card.statement_credits.find(row => row.name === credit.name), credit);
});

test("each seeded rewards card has local WebP artwork", async () => {
  const { cards } = await request("cards");
  assert.equal(cards.length, 4);
  await Promise.all(cards.map(async ({ slug }) => {
    const artwork = await fetch(`${address}/cards/${slug}.webp`);
    assert.equal(artwork.status, 200, slug);
    assert.match(artwork.headers.get("content-type"), /^image\/webp\b/, slug);
    const bytes = Buffer.from(await artwork.arrayBuffer());
    assert.equal(bytes.toString("ascii", 8, 12), "WEBP", slug);
  }));
});

test("rules saved from hidden transactions do not hide matching purchases by default", async () => {
  const { transactions } = await request("transactions?search=Chase%20Credit%20Card%20Payment&includeHidden=true");
  const path = `transactions/${transactions[0].id}`;
  const edited = await request(path, "PATCH", { category: "Shopping", createRule: true });
  assert.equal(edited.transaction.is_cc_payment, 1);
  assert.equal((await request("rules")).rules[0].hide_from_spending, 0);
  await request(path, "PATCH", { category: "Transfer", createRule: true });
  assert.equal((await request("rules")).rules[0].hide_from_spending, 1);
  await request(path, "PATCH", { category: "Shopping", createRule: true });
  assert.equal((await request("rules")).rules[0].hide_from_spending, 1);
  await request(path, "PATCH", { category: "Shopping", createRule: true, hideFromSpending: false });
  assert.equal((await request("rules")).rules[0].hide_from_spending, 0);
  await request(path, "PATCH", { category: "Shopping", createRule: true, hideFromSpending: true });
  const [rule] = (await request("rules")).rules;
  assert.equal(rule.hide_from_spending, 1);
  await request(path, "PATCH", { createRule: true, hideFromSpending: "yes" }, 400);
  await request(`rules/${rule.id}`, "DELETE");
});

test("sync can toggle, run without credentials, and reset demo", async () => {
  const status = await request("sync");
  assert.equal(status.demo, true);
  assert.deepEqual(status.items, []);
  assert.equal((await request("sync", "POST", { action: "toggle_auto_sync", enabled: false })).auto_sync_enabled, 0);
  assert.ok((await request("sync", "POST")).last_synced_at);
  assert.equal((await request("sync", "POST", { action: "reset_demo" })).last_synced_at, null);
  assert.equal((await request("dashboard")).hidden.count, 3);
  await request("sync", "POST", { action: "toggle_auto_sync" }, 400);
  assert.equal((await request("plaid/link-token", "POST")).configured, false);
  assert.equal((await request("plaid/exchange", "POST")).configured, false);
  await request("plaid/link-token", "POST", { product: "invalid" }, 400);
  assert.equal((await request("plaid/link-token", "POST", { itemId: "item-test" })).configured, false);
  assert.equal((await request("plaid/exchange", "POST", { itemId: "item-test" })).configured, false);
  await request("plaid/link-token", "POST", { itemId: 42 }, 400);
  await request("plaid/exchange", "POST", { itemId: "" }, 400);
});

test("Plaid encryption creates a private local key, authenticates ciphertext, and accepts key overrides", () => {
  const keyDir = mkdtempSync(join(dir, "keys-"));
  const keyPath = join(keyDir, ".encryption-key");
  const path = join(keyDir, "fixture.db");
  const original = process.env.APP_ENCRYPTION_KEY;
  try {
    const bytes = Buffer.alloc(32, 42);
    for (const key of [bytes.toString("hex"), bytes.toString("base64"), bytes.toString("base64").replace(/=$/, "")]) {
      process.env.APP_ENCRYPTION_KEY = key;
      assert.deepEqual(ensureEncryptionKey(path), bytes);
    }
    process.env.APP_ENCRYPTION_KEY = "fixture passphrase";
    assert.deepEqual(ensureEncryptionKey(path), createHash("sha256").update(process.env.APP_ENCRYPTION_KEY).digest());
    assert.equal(existsSync(keyPath), false);
    delete process.env.APP_ENCRYPTION_KEY;

    const secret = "fixture secret with unicode ☃";
    const stored = encryptSecret(secret, path);
    assert.equal(isEncrypted(stored), true);
    assert.equal(isEncrypted(secret), false);
    assert.notEqual(encryptSecret(secret, path), stored);
    assert.equal(decryptSecret(stored, path), secret);
    assert.equal(decryptSecret(encryptSecret("", path), path), "");
    assert.match(readFileSync(keyPath, "utf8"), /^[a-f0-9]{64}$/);
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    const [prefix, version, iv, tag, ciphertext] = stored.split(":");
    assert.equal(Buffer.from(iv, "base64").length, 12);
    assert.equal(Buffer.from(tag, "base64").length, 16);
    const changed = Buffer.from(ciphertext, "base64");
    changed[0] ^= 1;
    assert.throws(() => decryptSecret([prefix, version, iv, tag, changed.toString("base64")].join(":"), path));
    assert.throws(() => decryptSecret(secret, path), /Invalid encrypted secret/);
    process.env.APP_ENCRYPTION_KEY = bytes.toString("hex");
    assert.throws(() => decryptSecret(stored, path));
  } finally {
    if (original === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = original;
    rmSync(keyDir, { recursive: true, force: true });
  }
});

test("opening an existing database migrates plaintext Plaid credentials and tokens only once", async () => {
  await stopServer();
  const secret = "legacy-fixture-plaid-secret";
  const token = "legacy-fixture-access-token";
  const db = new Database(dbPath);
  const readSecret = () => db.prepare("SELECT secret FROM plaid_settings WHERE id=1").pluck().get();
  const readToken = () => db.prepare("SELECT access_token FROM plaid_items WHERE item_id='legacy-item'").pluck().get();
  try {
    db.prepare("INSERT INTO plaid_settings (id, client_id, secret) VALUES (1, 'legacy-client', ?)").run(secret);
    db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
      VALUES ('legacy-item', 'Fixture', ?, 'transactions', 'sandbox')`).run(token);
    db.pragma("wal_checkpoint(TRUNCATE)");
    assert.equal(readSecret(), secret);
    assert.equal(readToken(), token);
    await startServer();
    assert.equal((await request("sync")).configured, true);
    const [encryptedSecret, encryptedToken] = [readSecret(), readToken()];
    assert.equal(decryptSecret(encryptedSecret, dbPath), secret);
    assert.equal(decryptSecret(encryptedToken, dbPath), token);
    for (const suffix of ["", "-wal"]) {
      const path = dbPath + suffix;
      if (existsSync(path)) {
        assert.equal(readFileSync(path).includes(secret), false);
        assert.equal(readFileSync(path).includes(token), false);
      }
    }
    await stopServer();
    await startServer();
    assert.equal((await request("sync")).configured, true);
    assert.equal(readSecret(), encryptedSecret);
    assert.equal(readToken(), encryptedToken);
  } finally {
    db.exec("DELETE FROM plaid_settings WHERE id=1; DELETE FROM plaid_items WHERE item_id='legacy-item';");
    db.close();
  }
});

test("Plaid configuration can be saved, edited, and removed without exposing its secret", async () => {
  const fixtureSecret = "test-only-plaid-secret";
  const save = (body, expected) => request("sync", "POST", { action: "save_plaid_config", ...body }, expected);
  const clear = () => request("sync", "POST", { action: "clear_plaid_config" });
  const assertStatus = (status, source, env, clientId) => {
    assert.equal(status.configured, source !== null);
    assert.equal(status.config_source, source);
    assert.equal(status.plaid_env, env);
    assert.equal(status.plaid_client_id, clientId);
    assert.doesNotMatch(JSON.stringify(status), /secret/i);
  };
  assertStatus(await request("sync"), null, "sandbox", null);
  const db = new Database(join(dir, "test.db"));
  try {
    assertStatus(await save({ clientId: " test-client ", secret: fixtureSecret, env: "sandbox" }), "local", "sandbox", "test-client");
    assertStatus(await request("sync"), "local", "sandbox", "test-client");
    const encrypted = db.prepare("SELECT secret FROM plaid_settings WHERE id=1").get().secret;
    assert.equal(isEncrypted(encrypted), true);
    assert.equal(decryptSecret(encrypted, dbPath), fixtureSecret);
    assertStatus(await save({ clientId: "updated-client", secret: " ", env: "limited_production" }), "local", "limited_production", "updated-client");
    assert.equal(db.prepare("SELECT secret FROM plaid_settings WHERE id=1").get().secret, encrypted);
    assertStatus(await clear(), null, "sandbox", null);
    assertStatus(await clear(), null, "sandbox", null);
    assert.equal(db.prepare("SELECT id FROM plaid_settings").get(), undefined);
  } finally {
    db.close();
    await clear();
  }
});

test("Plaid configuration rejects missing credentials, invalid modes, and modes that conflict with linked accounts", async () => {
  const valid = { action: "save_plaid_config", clientId: "test-client", secret: "test-only-plaid-secret", env: "sandbox" };
  for (const invalid of [{ clientId: " " }, { clientId: 1 }, { secret: "" }, { secret: undefined },
    { secret: null }, { env: "production" }, { env: undefined }]) {
    await request("sync", "POST", { ...valid, ...invalid }, 400);
  }
  const db = new Database(join(dir, "test.db"));
  try {
    db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
      VALUES ('mode-test', 'Test Bank', 'test-token', 'transactions', 'limited_production')`).run();
    assert.match((await request("sync", "POST", valid, 409)).error, /does not match your linked accounts/);
    assert.equal((await request("sync")).configured, false);
  } finally {
    db.prepare("DELETE FROM plaid_items WHERE item_id='mode-test'").run();
    db.close();
  }
});

test("disconnect removes only the selected Plaid item and its data, even without credentials", async () => {
  const db = new Database(join(dir, "test.db"));
  const insertItem = db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
    VALUES (?, 'Test Bank', ?, 'transactions', 'sandbox')`);
  const insertAccount = db.prepare(`INSERT INTO accounts (name, institution, type, source, plaid_item_id)
    VALUES ('Test Bank', 'Test Bank', ?, ?, ?)`);
  const insertTransaction = db.prepare(`INSERT INTO transactions
    (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, '2026-12-12', 'Disconnect Test', '', 10, 'Dining', 'Dining', ?)`);
  const accounts = [];
  let retainedCard;
  let billId;
  const demoRows = table => db.prepare(`SELECT * FROM ${table} WHERE source='demo' ORDER BY id`).all();
  const demo = ["accounts", "transactions", "net_worth_snapshots"].map(demoRows);
  const disconnect = (itemId, expected = 200) => request("sync", "POST", { action: "disconnect_plaid", itemId }, expected);
  try {
    insertItem.run("disconnect-target", encryptSecret("fixture-token", db.name));
    insertItem.run("disconnect-other", encryptSecret("other-fixture-token", db.name));
    for (const [type, source, itemId] of [
      ["checking", "plaid", "disconnect-target"],
      ["investment", "plaid", "disconnect-target"],
      ["checking", "plaid", "disconnect-other"],
      ["cash", "apple_cash", null],
    ]) {
      const id = insertAccount.run(type, source, itemId).lastInsertRowid;
      accounts.push(id);
      insertTransaction.run(id, source);
    }
    assert.deepEqual(await disconnect(undefined, 400), { error: "A Plaid item ID is required." });
    assert.deepEqual(await disconnect(" ", 400), { error: "Invalid Plaid item ID." });
    assert.deepEqual(await disconnect("unknown-item", 404), { error: "Plaid connection not found." });
    assert.deepEqual((await request("sync")).items.map(item => item.item_id), ["disconnect-target", "disconnect-other"]);
    retainedCard = db.prepare(`INSERT INTO accounts (name, institution, type, subtype, source, plaid_item_id, balance)
      VALUES ('Separate Card', 'Test Bank', 'credit', 'credit card', 'plaid', 'disconnect-other', 60)`).run().lastInsertRowid;
    const dueDate = (await request("cash-flow")).daily[0].date;
    await request("cash-flow", "PUT", { cardId: retainedCard, checkingId: accounts[0], date: dueDate, amount: 20.05 });
    const merchantName = "Bill from disconnected bank";
    const { schedule } = await request("recurring", "POST", { merchantName, kind: "bill", cadence: "monthly", amount: 115,
      nextRenewalDate: dueDate, accountId: accounts[0] });
    billId = schedule.id;
    assert.equal((await request("cash-flow")).daily[0].events.find(row => row.name === merchantName).accountId, accounts[0]);

    const remaining = table => db.prepare(`SELECT * FROM ${table} WHERE ${table === "accounts" ? "id" : "account_id"} IN (?, ?) ORDER BY id`);
    const preserved = ["accounts", "transactions"].map(table => remaining(table).all(...accounts.slice(2)));
    const result = await disconnect("disconnect-target");
    assert.deepEqual(result.items.map(item => item.item_id), ["disconnect-other"]);
    assert.equal(result.plaidRemovalUnconfirmed, true);
    for (const [index, table] of ["accounts", "transactions"].entries()) {
      assert.deepEqual(remaining(table).all(...accounts.slice(0, 2)), []);
      assert.deepEqual(remaining(table).all(...accounts.slice(2)), preserved[index]);
    }
    assert.deepEqual(["accounts", "transactions", "net_worth_snapshots"].map(demoRows), demo);
    const forecast = await request("cash-flow");
    assert.deepEqual(forecast.statements, [{ cardId: retainedCard, checkingId: null, date: dueDate, amountCents: 2005 }]);
    assert.equal(forecast.daily[0].credit, 60);
    assert.ok(!forecast.daily[0].events.some(row => row.name === merchantName));
    assert.deepEqual(forecast.excludedBills.find(row => row.name === merchantName), { name: merchantName, date: dueDate });
    await request("cash-flow", "PUT", { cardId: retainedCard, checkingId: accounts[2], date: dueDate, amount: 20.05 });
    assert.equal((await request("cash-flow")).daily[0].credit, 39.95);
    await disconnect("disconnect-target", 404);
  } finally {
    if (billId) db.prepare("DELETE FROM recurring_schedules WHERE id=?").run(billId);
    for (const id of accounts) {
      db.prepare("DELETE FROM transactions WHERE account_id=?").run(id);
      db.prepare("DELETE FROM accounts WHERE id=?").run(id);
    }
    db.prepare("DELETE FROM plaid_items WHERE item_id IN ('disconnect-target', 'disconnect-other')").run();
    if (retainedCard) db.prepare("DELETE FROM accounts WHERE id=?").run(retainedCard);
    db.close();
  }
});

test("Plaid transfer hints exclude brokerage funding and incoming transfers from spending", async () => {
  const db = new Database(join(dir, "test.db"));
  const merchants = ["Brokerage funding", "Wallet deposit", "Office supplies"];
  const hints = ["TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS", "TRANSFER_IN", "GENERAL_MERCHANDISE_OFFICE_SUPPLIES"];
  const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES ((SELECT MIN(id) FROM accounts), '2026-12-12', ?, ?, 50, 'Shopping', ?, 'demo')`);
  const ids = merchants.map((merchant, index) => insert.run(merchant, merchant, hints[index]).lastInsertRowid);
  try {
    const { rule } = await request("rules", "POST", { pattern: "no-matching-merchant", category: "Shopping" });
    await request(`rules/${rule.id}`, "DELETE");
    const rows = (await request("transactions?includeHidden=true")).transactions;
    assert.deepEqual(ids.map(id => {
      const row = rows.find(txn => txn.id === id);
      return [row.category, row.is_transfer, row.is_cc_payment];
    }), [["Transfer", 1, 0], ["Transfer", 1, 0], ["Shopping", 0, 0]]);
  } finally {
    for (const id of ids) db.prepare("DELETE FROM transactions WHERE id=?").run(id);
    db.close();
  }
});

test("budgets validate input, feed the dashboard, and reset with demo data", async () => {
  const initial = await request("budgets");
  assert.equal(initial.demo, true);
  assert.equal(initial.month, "2026-12");
  assert.equal(initial.mode, "flex");
  const dashboard = await request("dashboard?month=2026-12");
  assert.deepEqual(dashboard.budget, initial);
  assert.equal(initial.totalSpent, dashboard.kpis.spending);
  assert.equal((await request("dashboard?month=2026-11")).budget.month, "2026-11");
  assert.equal((await request("dashboard?range=all")).budget.month, "2026-12");

  const dining = { category: "Dining", bucket: "flex", monthly_target: 250, rollover_enabled: true };
  const saved = await request("budgets", "PUT", { month: "2026-12", mode: "category", expected_income: null, categories: [dining] });
  assert.equal(saved.mode, "category");
  assert.equal(saved.settings.expected_income, null);
  assert.equal(saved.settings.flex_target, 1500);
  assert.equal(saved.lines.find(row => row.category === "Dining").monthly_target, 250);
  assert.equal((await request("dashboard")).budget.leftToSpend, saved.leftToSpend);

  await request("budgets", "PUT", { month: "2026-12", rollover_start_month: null }, 400);
  assert.equal((await request("budgets")).settings.rollover_start_month, "2026-09");

  for (const body of [
    { mode: "weekly" }, { flex_target: -1 }, { expected_income: "5000" }, { month: "2026-13" },
    { rollover_start_month: "soon" }, { categories: {} }, { categories: [null] },
    { categories: [{ ...dining, category: "Income" }] }, { categories: [{ ...dining, bucket: "other" }] },
    { categories: [{ ...dining, rollover_enabled: "yes" }] },
    { mode: "flex", categories: [{ ...dining, monthly_target: -5 }] },
  ]) await request("budgets", "PUT", body, 400);
  await request("budgets?month=bad", "GET", undefined, 400);
  assert.equal((await request("budgets")).mode, "category");
  const crossSite = await fetch(`${address}/api/budgets`, {
    method: "PUT", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, body: "{}",
  });
  assert.equal(crossSite.status, 403);

  const db = new Database(join(dir, "test.db"));
  let account;
  try {
    account = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES ('Budget Test', 'Test', 'checking', 'test')")
      .run().lastInsertRowid;
    const real = await request("budgets");
    assert.equal(real.demo, false);
    assert.equal(real.mode, "flex");
    assert.equal(real.totalSpent, 0);
    assert.equal(real.settings.flex_target, null);
    await request("budgets", "PUT", { demo: true, flex_target: 1, categories: [dining] }, 409);
    assert.deepEqual(await request("budgets"), real);
    await request("budgets", "PUT", { demo: false, flex_target: 900 });
    await request("sync", "POST", { action: "reset_demo" });
    assert.equal((await request("budgets")).settings.flex_target, 900);
    const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, category, original_category, amount, source)
      VALUES (?, ?, 'Budget Test', 'Budget Test', 'Dining', 'Dining', 10, 'test')`);
    insert.run(account, "2020-01-05");
    insert.run(account, "2020-02-05");
    const current = new Date().toISOString().slice(0, 7);
    for (const query of ["", "?month=2020-02"]) assert.equal((await request(`dashboard${query}`)).budget.month, current);
    assert.equal((await request("dashboard?month=2020-01")).budget.month, "2020-01");
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.prepare("DELETE FROM budget_settings WHERE source='real'").run();
    db.close();
  }
  const reset = await request("budgets");
  assert.equal(reset.demo, true);
  assert.deepEqual(reset, initial);
});

test("recurring schedules support CRUD, repeat detection, source isolation and demo reset", async () => {
  const initial = await request("recurring");
  const netflix = initial.schedules.find(row => row.merchantName === "Netflix");
  assert.equal(initial.demo, true);
  assert.equal(initial.calendar.month, "2026-12");
  assert.deepEqual((await request("dashboard")).recurringSummary, initial.summary);
  assert.equal(netflix.hasPriceHike, true);
  assert.equal(netflix.previousAmount, 15.99);
  const utility = initial.schedules.find(row => row.merchantName === "Electric Utility");
  assert.equal(utility.kind, "bill");
  assert.equal(utility.isVariable, true);
  assert.equal(utility.hasPriceHike, false);
  assert.ok(initial.calendar.events.some(event => event.id === netflix.id && event.date === "2026-12-02"));
  assert.ok((await request("recurring", "POST", { action: "detect" })).detectedCount >= 7);
  assert.equal((await request("recurring")).schedules.find(row => row.merchantName === "Netflix").id, netflix.id);
  await request("recurring?month=2026-13", "GET", undefined, 400);

  const input = { merchantName: "Weekly Test", category: "Utilities", kind: "bill", cadence: "weekly", amount: 7,
    nextRenewalDate: "2027-01-01", notes: "Manual" };
  await request("recurring", "POST", { ...input, nextRenewalDate: "2027-02-29" }, 400);
  const { schedule } = await request("recurring", "POST", input);
  assert.equal(schedule.isManual, true);
  await request("recurring", "POST", { ...input, merchantName: "weekly test" }, 409);
  const january = await request("recurring?month=2027-01");
  assert.deepEqual(january.calendar.events.filter(event => event.id === schedule.id).map(event => event.date),
    ["2027-01-01", "2027-01-08", "2027-01-15", "2027-01-22", "2027-01-29"]);
  assert.equal(january.summary.activeCount, initial.summary.activeCount + 1);
  const path = `recurring/${schedule.id}`;
  const { schedule: canceled } = await request(path, "PATCH", { status: "canceled", amount: 9 });
  assert.equal(canceled.userEdited, true);
  await request(path, "PATCH", { amount: -1 }, 400);
  await request("recurring", "POST", { action: "detect" });
  const afterDetect = await request("recurring?month=2027-01");
  assert.deepEqual(afterDetect.schedules.find(row => row.id === schedule.id), canceled);
  assert.equal(afterDetect.calendar.events.some(event => event.id === schedule.id), false);
  assert.equal(afterDetect.summary.canceledCount, 1);
  assert.equal((await fetch(`${address}/api/${path}`, { method: "DELETE", headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.deepEqual(await request(path, "DELETE"), { deleted: true });
  await request(path, "DELETE", undefined, 404);

  const { schedule: demo } = await request("recurring", "POST", input);
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES ('Recurring Test', 'Test', 'checking', 'test')")
    .run().lastInsertRowid;
  try {
    const real = await request("recurring");
    assert.equal(real.demo, false);
    assert.deepEqual(real.schedules, []);
    assert.deepEqual(real.calendar.events, []);
    assert.equal(real.summary.activeCount, 0);
    await request(`recurring/${demo.id}`, "PATCH", { status: "paused" }, 404);
    await request(`recurring/${demo.id}`, "DELETE", undefined, 404);
    await request("recurring", "POST", { ...input, accountId: netflix.accountId }, 400);
    const { schedule: realSchedule } = await request("recurring", "POST", { ...input, accountId: account });
    const beforeReset = (await request("recurring")).schedules;
    await request("sync", "POST", { action: "reset_demo" });
    assert.deepEqual((await request("recurring")).schedules, beforeReset);
    assert.equal(db.prepare("SELECT 1 FROM recurring_schedules WHERE source='demo' AND is_manual=1").get(), undefined);
    await request(`recurring/${realSchedule.id}`, "DELETE");
  } finally {
    db.prepare("DELETE FROM recurring_schedules WHERE source='real'").run();
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
  assert.equal((await request("recurring")).schedules.find(row => row.merchantName === "Netflix").hasPriceHike, true);
});

test("cash flow combines active bills, payroll and statement transfers without mixing demo and real accounts", async () => {
  const demo = await request("cash-flow");
  assert.equal(demo.demo, true);
  assert.equal(demo.asOf, "2026-12-28");
  assert.equal(demo.daily.length, 90);
  assert.equal(demo.daily[0].date, "2026-12-29");
  assert.equal(demo.daily.at(-1).date, "2027-03-28");
  const events = demo.daily.flatMap(row => row.events);
  assert.deepEqual(events.filter(event => event.kind === "income").map(({ date }) => date),
    ["2027-01-01", "2027-01-15", "2027-02-01", "2027-02-15", "2027-03-01", "2027-03-15"]);
  assert.equal(events.find(event => event.name === "Electric Utility").accountId, demo.accounts.find(row => row.type === "checking").id);
  const payment = events.find(event => event.kind === "payment");
  assert.equal(payment.date, "2027-01-10");
  assert.equal(payment.amount, 695);
  const recurring = await request("recurring");
  const netflix = recurring.schedules.find(row => row.merchantName === "Netflix");
  assert.ok(recurring.accounts.some(row => row.id === netflix.accountId && row.type === "credit"));
  await request(`recurring/${netflix.id}`, "PATCH", { status: "paused" });
  try {
    const merchantName = "Manual household bill";
    const { schedule } = await request("recurring", "POST", { merchantName, kind: "bill", cadence: "monthly", amount: 115,
      nextRenewalDate: "2027-01-10" });
    assert.equal(schedule.accountId, null);
    assert.ok((await request("cash-flow")).excludedBills.some(row => row.name === merchantName));
    const accountId = recurring.accounts.find(row => row.type === "checking").id;
    await request(`recurring/${schedule.id}`, "PATCH", { accountId });
    const forecast = (await request("cash-flow")).daily.flatMap(row => row.events);
    assert.ok(!forecast.some(event => event.name === "Netflix"));
    assert.equal(forecast.find(event => event.name === merchantName).accountId, accountId);
  } finally {
    await request("sync", "POST", { action: "reset_demo" });
  }

  const db = new Database(join(dir, "test.db"));
  db.pragma("foreign_keys = ON");
  const insert = db.prepare("INSERT INTO accounts (name, institution, type, source, balance) VALUES (?, 'Test', ?, 'test', ?)");
  const checkingId = insert.run("Checking", "checking", 100).lastInsertRowid;
  const cardId = insert.run("Card", "credit", 50).lastInsertRowid;
  try {
    const real = await request("cash-flow");
    assert.deepEqual([real.demo, real.statements, real.accounts.map(row => row.id)], [false, [], [cardId, checkingId]]);
    const next = real.daily[0].date;
    const input = { cardId, checkingId, date: next, amount: 20.05 };
    await request("cash-flow", "PUT", { ...input, cardId: payment.accountId }, 400);
    await request("cash-flow", "PUT", { ...input, date: "2027-02-30" }, 400);
    await request("cash-flow", "PUT", { ...input, amount: 20.055 }, 400);
    await request("cash-flow", "PUT", input);
    const [first] = (await request("cash-flow")).daily;
    assert.deepEqual([first.checking, first.credit], [79.95, 29.95]);
    await request("cash-flow", "PUT", { ...input, date: real.asOf });
    const dueToday = await request("cash-flow");
    assert.deepEqual([dueToday.opening.checking, dueToday.opening.credit], [100, 50]);
    assert.deepEqual([dueToday.today.checking, dueToday.today.credit, dueToday.today.events[0].kind], [79.95, 29.95, "payment"]);
    assert.deepEqual([dueToday.daily[0].checking, dueToday.daily[0].credit, dueToday.daily[0].events], [79.95, 29.95, []]);
    await request("cash-flow", "PUT", { cardId, date: null });
    assert.deepEqual((await request("cash-flow")).statements, []);
  } finally {
    db.prepare("DELETE FROM accounts WHERE id IN (?, ?)").run(cardId, checkingId);
    db.close();
  }
});

test("imports all three CSV formats, skips duplicates and invalid rows, and preserves imported data on demo reset", async () => {
  const upload = (source, csvText, status = 200) => request("import/csv", "POST", { source, csvText }, status);
  const apple = 'Transaction Date,Description,Merchant,Category,Type,Amount (USD)\n1/5/2027,"Apple Store, online",Apple Store,Shopping,Purchase,34.99\n1/9/2027,Payment received,Apple,Payment,Payment,-50\n2/31/2027,Invalid,Store,Shopping,Purchase,7';
  await upload("apple_card", "", 400);
  await upload("apple_card", 'Date,Amount\n"unclosed', 400);
  assert.deepEqual(await upload("apple_card", apple.split("\n")[0]), { imported: 0, skipped: 0, hidden: 0, skippedReasons: [] });
  assert.equal((await request("dashboard")).demo, true);
  const { cards } = await request("cards");
  const amex = cards.find(card => card.slug === "amex-gold");
  const appleCard = cards.find(card => card.slug === "apple-card");
  assert.ok(appleCard.manual_points_balance > 0);
  await request(`cards/${amex.id}`, "PATCH", { manual_points_balance: amex.manual_points_balance });
  assert.deepEqual(await upload("apple_card", apple), { imported: 2, skipped: 1, hidden: 1, skippedReasons: [csvSkip('invalid_date', [4])] });
  const afterImport = (await request("cards")).cards;
  assert.equal(afterImport.find(card => card.id === amex.id).manual_points_balance, amex.manual_points_balance);
  assert.equal(afterImport.find(card => card.id === appleCard.id).manual_points_balance, 0);
  assert.deepEqual(await upload("apple_card", apple), { imported: 0, skipped: 3, hidden: 0, skippedReasons: [csvSkip('duplicate', [2, 3]), csvSkip('invalid_date', [4])] });
  const venmo = "Account Statement - Venmo\nID,Datetime,Type,Status,Note,From,To,Amount (total)\n123,2027-01-20T10:00:00,Payment,Complete,Pizza,Me,Alex,-$15.00\n124,2027-01-22T10:00:00,Standard Transfer,Complete,Bank,Me,Bank,-$35.00";
  assert.match((await upload("apple_card", venmo, 400)).error, /do not match Apple Card/);
  assert.match((await upload("venmo", apple, 400)).error, /do not match Venmo/);
  assert.deepEqual(await upload("venmo", venmo), { imported: 2, skipped: 0, hidden: 1, skippedReasons: [] });
  const cash = "Date,Description,Type,Amount\n2027-01-21,Sent to Jamie,Payment,-$20.00";
  assert.match((await upload("apple_card", cash, 400)).error, /do not match Apple Card/);
  assert.match((await upload("apple_cash", apple, 400)).error, /do not match Apple Cash/);
  assert.deepEqual(await upload("apple_cash", cash), { imported: 1, skipped: 0, hidden: 0, skippedReasons: [] });
  const dashboard = await request("dashboard");
  assert.equal(dashboard.demo, false);
  assert.deepEqual(dashboard.availableMonths, ["2027-01"]);
  assert.equal(dashboard.kpis.spending, 69.99);
  assert.equal(dashboard.hidden.count, 2);
  assert.equal((await request("transactions?includeHidden=true")).transactions.length, 5);
  await request("sync", "POST", { action: "reset_demo" });
  assert.equal((await request("transactions?includeHidden=true")).transactions.length, 5);
  assert.equal((await request("cards")).cards.find(card => card.slug === "chase-freedom-flex").manual_points_balance, 100);
  assert.equal((await request("net-worth")).assets.length, 2);
});

test("Apple Card import normalizes purchases and returns without changing import identity", async () => {
  const db = new Database(join(dir, "test.db"));
  const { id: account } = db.prepare("SELECT id FROM accounts WHERE source='apple_card'").get();
  const date = "2024-12-03";
  const purchase = "Apple Store #r050 100 Market St";
  const refund = "Apple.com/us One Apple Park Way Cupertino 95014 Ca Usa (return)";
  const csvText = [
    "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
    `12/3/2024,Retail,${purchase},Shopping,Purchase,500`,
    `12/3/2024,Retail,${refund},Shopping,Refund,100`,
  ].join("\n");
  try {
    const legacyKey = `${JSON.stringify(["apple_card", date, purchase, "Retail Purchase", 500])}:1`;
    db.prepare(`INSERT INTO transactions
      (import_key, account_id, date, merchant_name, description, amount, category, original_category, source)
      VALUES (?, ?, ?, ?, 'Retail Purchase', 500, 'Shopping', 'Shopping', 'apple_card')`)
      .run(legacyKey, account, date, purchase);
    await stopServer();
    await startServer();
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }), { imported: 1, skipped: 1, hidden: 0, skippedReasons: [csvSkip('duplicate', [2])] });
    assert.deepEqual(await request("import/csv", "POST", { source: "apple_card", csvText }), { imported: 0, skipped: 2, hidden: 0, skippedReasons: [csvSkip('duplicate', [2, 3])] });
    assert.deepEqual((await request("dashboard?month=2024-12")).topMerchants, [
      { merchant: "Apple Store", amount: 400, count: 2 },
    ]);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=? AND date=?").run(account, date);
    db.close();
  }
});

test("Apple Cash accepts both USD amount headers without accepting Apple Card exports", async () => {
  for (const [index, header] of ["Amount USD", "Amount (USD)"].entries()) {
    const cash = `Date,Description,Type,${header}\n2027-01-22,Coffee ${index},Payment,-5`;
    const upload = csvText => request("import/csv", "POST", { source: "apple_cash", csvText });
    assert.deepEqual(await upload(cash), { imported: 1, skipped: 0, hidden: 0, skippedReasons: [] });
    for (const dates of ["Transaction Date", "Transaction Date,Clearing Date", "Date,Clearing Date"]) {
      const result = await request("import/csv", "POST", { source: "apple_cash", csvText: `${dates},Description,Type,${header}` }, 400);
      assert.match(result.error, /do not match Apple Cash/);
    }
  }
});

test("reopening a legacy database backfills the card catalog without overwriting user data", async () => {
  const { card: added } = await request("cards", "POST", { catalog_slug: "chase-amazon-prime" }, 201);
  await stopServer();
  const db = new Database(join(dir, "test.db"));
  const snapshot = () => db.prepare("SELECT * FROM credit_cards ORDER BY id").all();
  const reserve = snapshot().find(card => card.slug === "chase-sapphire-reserve");
  const prime = snapshot().find(card => card.slug === "chase-amazon-prime");
  const legacyCredits = [
    { name: " Annual TRAVEL Credit ", amount: 295, used: 230, notes: "My travel notes" },
    { name: "The Edit (eligible stays)", amount: 500, used: 125 },
    { name: "Exclusive Tables dining", amount: 300, used: 75 },
  ];
  const custom = { name: "Custom credit", amount: 25, used: 5, cadence: "Annual", notes: "Personal" };
  const legacyRates = {
    base: 2, categories: { Dining: 4 }, merchantRates: [
      { pattern: "Chase Travel", rate: 9 }, { pattern: "Airlines", rate: 4 },
      { pattern: "Hotel", rate: 4 }, { pattern: "My Merchant", rate: 7 },
    ],
  };
  try {
    db.exec("ALTER TABLE credit_cards DROP COLUMN perks_json");
    db.prepare("UPDATE credit_cards SET statement_credits_json=?, earning_rules_json=?, manual_points_balance=1234, cpp_cents=3 WHERE id=?")
      .run(JSON.stringify([...legacyCredits, custom]), JSON.stringify(legacyRates), reserve.id);
    db.prepare("UPDATE credit_cards SET earning_rules_json=? WHERE id=?")
      .run(JSON.stringify({ base: 1, categories: { Dining: 2 } }), prime.id);
    const account = db.prepare("SELECT id FROM accounts WHERE source='apple_card'").get().id;
    const { lastInsertRowid } = db.prepare(`INSERT INTO transactions
      (account_id, card_id, date, merchant_name, description, amount, category, original_category, estimated_points, source)
      VALUES (?, ?, '2027-02-01', 'Lyft', 'Lyft', 20, 'Travel', 'Travel', 40, 'apple_card')`).run(account, reserve.id);
    const points = () => db.prepare("SELECT estimated_points FROM transactions WHERE id=?").get(lastInsertRowid).estimated_points;

    assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('credit_cards') WHERE name='perks_json'").get(), undefined);
    assert.equal(points(), 40);
    await startServer();
    const migrated = await request("cards");
    const card = migrated.cards.find(({ id }) => id === reserve.id);
    assert.equal(card.manual_points_balance, 1234);
    assert.equal(card.cpp_cents, 3);
    assert.equal(card.statement_credits.length, 11);
    assert.deepEqual(card.statement_credits.slice(0, 3).map(({ name, amount, used }) => ({ name, amount, used })),
      legacyCredits.map(({ name, amount, used }) => ({ name, amount, used })));
    assert.equal(card.statement_credits[0].notes, "My travel notes");
    assert.equal(card.statement_credits[0].cadence, "Annual");
    assert.equal(card.statement_credits[1].cadence, "Annual");
    assert.match(card.statement_credits[1].notes, /prepaid/);
    assert.deepEqual(card.statement_credits[3], custom);
    assert.ok(card.statement_credits.slice(4).some(({ name }) => name === "StubHub & Viagogo"));
    assert.ok(card.statement_credits.slice(4).every(({ used }) => used === 0));
    assert.equal(card.perks.length, 4);
    assert.equal(db.prepare("SELECT [notnull] FROM pragma_table_info('credit_cards') WHERE name='perks_json'").get().notnull, 1);
    assert.deepEqual(card.earning_rules, {
      ...legacyRates, merchantRates: [...legacyRates.merchantRates, { pattern: "Lyft", rate: 5 }],
    });
    assert.deepEqual(migrated.cards.find(({ id }) => id === prime.id).earning_rules.categories, { Dining: 2, Gas: 2 });
    assert.equal(points(), 100);

    const beforeRestart = snapshot();
    await stopServer();
    await startServer();
    assert.deepEqual(await request("cards"), migrated);
    assert.deepEqual(snapshot(), beforeRestart);
    assert.equal(points(), 100);
  } finally {
    db.close();
    await request(`cards/${added.id}`, "DELETE");
  }
});

test("transaction review migrates history, tracks imports, and preserves scoped custom tags", async () => {
  await stopServer();
  const db = new Database(join(dir, "test.db"));
  try {
    db.exec("ALTER TABLE transactions DROP COLUMN review_state; ALTER TABLE transactions DROP COLUMN is_uncategorized;");
    const account = db.prepare("SELECT id FROM accounts WHERE source='apple_card'").get().id;
    const insert = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
      VALUES (?, '2027-07-01', ?, '', ?, ?, ?, 'apple_card')`);
    const add = (...values) => Number(insert.run(account, ...values).lastInsertRowid);
    const normal = add("Queue example regular", 12, "Dining", "Dining");
    const uncategorized = add("Queue example mystery", 25, "Shopping", "");
    const large = add("Queue example large", -500, "Shopping", "Shopping");
    await startServer();
    const queue = () => request("transactions?review=true&search=Queue+example");
    const tagsPath = id => `transactions/${id}/tags`;

    assert.deepEqual((await queue()).transactions.map(row => [row.id, row.reviewReasons]),
      [[large, ["Large amount"]], [uncategorized, ["Uncategorized"]]]);
    const csvText = [
      "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
      "7/2/2027,Queue example import,Queue example import,Dining,Purchase,20",
      "7/2/2027,Queue example no category,Queue example no category,,Purchase,18",
    ].join("\n");
    const imported = await request("import/csv", "POST", { source: "apple_card", csvText });
    assert.equal(imported.imported, 2);
    const rows = (await queue()).transactions;
    const newDining = rows.find(row => row.merchant_name === "Queue example import");
    const newUnknown = rows.find(row => row.merchant_name === "Queue example no category");
    assert.deepEqual(newDining.reviewReasons, ["New"]);
    assert.deepEqual(newUnknown.reviewReasons, ["New", "Uncategorized"]);
    await request(`transactions/${uncategorized}`, "PATCH", { category: "Shopping" });
    assert.ok(!(await queue()).transactions.some(row => row.id === uncategorized));

    const exampleTag = "Reimbursable Example";
    const { tag } = await request(tagsPath(normal), "PATCH", { action: "create", name: `  ${exampleTag}  ` });
    assert.equal(tag.name, exampleTag);
    assert.deepEqual((await request(tagsPath(large), "PATCH", { action: "create", name: exampleTag.toLowerCase() })).tag, tag);
    await request(tagsPath(newDining.id), "PATCH", { action: "add", tagId: tag.id });
    await request(tagsPath(normal), "PATCH", { action: "remove", tagId: tag.id });
    await request(tagsPath(normal), "PATCH", { action: "create", name: " " }, 400);
    await request("transactions?tag=oops", "GET", undefined, 400);
    const tagged = () => request(`transactions?tag=${tag.id}&search=Queue+example`);
    assert.deepEqual((await tagged()).transactions.map(row => [row.category, row.tags]), [["Dining", [tag]], ["Shopping", [tag]]]);
    assert.equal((await request(`transactions?tag=${tag.id}&category=Dining`)).totals.count, 1);

    const demoId = db.prepare("SELECT id FROM transactions WHERE source='demo' LIMIT 1").get().id;
    const demoTag = Number(db.prepare("INSERT INTO tags (source, name, name_key) VALUES ('demo', 'Demo-only', 'demo-only')").run().lastInsertRowid);
    assert.ok(!(await tagged()).tags.some(tag => tag.id === demoTag));
    await request(tagsPath(large), "PATCH", { action: "add", tagId: demoTag }, 404);
    await request(tagsPath(demoId), "PATCH", { action: "create", name: "Other" }, 404);
    await request("transactions/review", "PATCH", { ids: [] }, 400);
    await request("transactions/review", "PATCH", { ids: [large, demoId] }, 404);
    assert.ok((await queue()).transactions.some(row => row.id === large));
    assert.deepEqual(await request("transactions/review", "PATCH", { ids: [large] }), { reviewed: 1 });
    assert.deepEqual(await request("transactions/review", "PATCH", { ids: [newDining.id, newUnknown.id] }), { reviewed: 2 });
    assert.deepEqual((await queue()).transactions, []);

    await stopServer();
    await startServer();
    assert.deepEqual((await queue()).transactions, []);
    assert.deepEqual((await tagged()).transactions.map(row => row.tags), [[tag], [tag]]);
    db.pragma("foreign_keys = ON");
    db.prepare("DELETE FROM transactions WHERE id=?").run(large);
    assert.equal(db.prepare("SELECT 1 FROM transaction_tags WHERE transaction_id=?").get(large), undefined);
  } finally {
    db.close();
  }
});

test("a stale review or tag action cannot target a replacement for a deleted transaction ID", async () => {
  await request("transactions");
  const db = new Database(join(dir, "test.db"));
  const item = "stale-review-item";
  try {
    db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
      VALUES (?, 'Fixture', '', 'transactions', 'sandbox')`).run(item);
    const createAccount = db.prepare(`INSERT INTO accounts (name, institution, type, source, plaid_item_id)
      VALUES ('Fixture', 'Fixture', 'checking', 'plaid', ?)`);
    const keptAccount = createAccount.run(null).lastInsertRowid;
    const account = createAccount.run(item).lastInsertRowid;
    const insert = db.prepare(`INSERT INTO transactions
      (plaid_transaction_id, account_id, date, merchant_name, description, amount, category, original_category, source)
      VALUES (?, ?, '2027-07-03', ?, '', 23, 'Dining', 'Dining', 'plaid')`);
    const kept = Number(insert.run("stale-review-kept", keptAccount, "Stale review kept").lastInsertRowid);
    const deleted = Number(insert.run("stale-review-deleted", account, "Stale review deleted").lastInsertRowid);
    const { tag } = await request(`transactions/${kept}/tags`, "PATCH", { action: "create", name: "Stale review tag" });
    await request("transactions/review", "PATCH", { ids: [kept] });

    await stopServer();
    const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name='transactions'").get();
    db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      db.exec(sql.replace(/^CREATE TABLE (?:"transactions"|transactions)/i, "CREATE TABLE transactions_legacy").replace(/\s+AUTOINCREMENT\b/i, ""));
      db.exec(`INSERT INTO transactions_legacy SELECT * FROM transactions;
        DROP TABLE transactions;
        ALTER TABLE transactions_legacy RENAME TO transactions;`);
      db.exec("ALTER TABLE transactions DROP COLUMN is_pending");
    })();
    await startServer();

    const find = (name, review = false) => request(`transactions?review=${review}&search=${encodeURIComponent(name)}`);
    const migrated = (await find("Stale review kept")).transactions[0];
    assert.equal(migrated.id, kept);
    assert.equal(migrated.is_pending, 0);
    assert.deepEqual(migrated.tags, [tag]);
    assert.deepEqual(migrated.reviewReasons, []);
    const stale = (await find("Stale review deleted", true)).transactions[0];
    assert.equal(stale.id, deleted);

    await request("sync", "POST", { action: "disconnect_plaid", itemId: item });
    const csvText = "Transaction Date,Description,Merchant,Category,Type,Amount (USD)\n7/3/2027,Stale review replacement,Stale review replacement,Dining,Purchase,24";
    assert.equal((await request("import/csv", "POST", { source: "apple_card", csvText })).imported, 1);
    await request("transactions/review", "PATCH", { ids: [stale.id] }, 404);
    await request(`transactions/${stale.id}/tags`, "PATCH", { action: "add", tagId: tag.id }, 404);
    const replacement = (await find("Stale review replacement", true)).transactions[0];
    assert.ok(replacement.id > stale.id);
    assert.deepEqual(replacement.tags, []);
  } finally {
    db.close();
  }
});

const cents = value => Math.round(value * 100);
const total = rows => rows.reduce((sum, row) => sum + cents(row.value), 0);

test("demo holdings reconcile to account balances, aggregate across accounts, and filter by account", async () => {
  await stopServer();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `test.db${suffix}`), { force: true });
  await startServer();
  const data = await request("investments");
  assert.equal(data.demo, true);
  assert.deepEqual(data.accounts.map(row => [row.name, row.balance, row.holdingsValue]),
    [["Fidelity Brokerage", 42721.38, 42721.38], ["Vanguard 401k", 96380.17, 96380.17]]);
  assert.equal(data.totalValue, 139101.55);
  assert.equal(total(data.holdings), cents(data.totalValue));
  assert.equal(total(data.allocation.assetClass), cents(data.totalValue));
  assert.equal(total(data.allocation.account), cents(data.totalValue));
  assert.deepEqual(data.allocation.assetClass.map(row => row.name).sort(),
    ["Cash", "ETFs", "Equities", "Fixed Income", "Mutual Funds"]);
  const vti = data.holdings.find(row => row.ticker === "VTI");
  assert.equal(data.holdings[0], vti);
  assert.deepEqual([vti.quantity, vti.value, vti.gain, vti.accounts],
    [140, 40796, 8831, ["Fidelity Brokerage", "Vanguard 401k"]]);
  assert.equal(data.concentration.top1, vti.percent);
  assert.ok(data.concentration.top1 < data.concentration.top3 && data.concentration.top10 < 100);
  const unknownBasis = data.holdings.find(row => row.ticker === "VTIVX");
  assert.deepEqual([unknownBasis.costBasis, unknownBasis.gain], [null, null]);
  assert.ok(data.gains.coveredValue < data.totalValue);
  assert.equal(cents(data.gains.unrealized), cents(data.gains.coveredValue) - cents(data.gains.costBasis));

  const fidelity = data.accounts[0].id;
  const filtered = await request(`investments?accountId=${fidelity}`);
  assert.equal(filtered.totalValue, 42721.38);
  assert.equal(filtered.holdings.find(row => row.ticker === "VTI").value, 8742);
  assert.deepEqual(filtered.allocation.account.map(row => [row.name, row.percent]), [["Fidelity Brokerage", 100]]);
  await request("investments?accountId=nope", "GET", undefined, 400);
  await request("investments?accountId=999999", "GET", undefined, 404);

  await request("sync", "POST", { action: "reset_demo" });
  assert.deepEqual((await request("investments")).holdings, data.holdings);
});

test("real accounts hide demo holdings, unknown values stay unknown, and disconnect removes positions", async () => {
  const db = new Database(join(dir, "test.db"));
  db.pragma("foreign_keys = ON");
  const item = "holdings-item";
  const demoSecurities = db.prepare("SELECT COUNT(*) FROM securities").pluck().get();
  try {
    db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
      VALUES (?, 'Fixture', '', 'investments', 'sandbox')`).run(item);
    const account = db.prepare(`INSERT INTO accounts (name, institution, type, balance, source, plaid_item_id)
      VALUES (?, 'Fixture', 'investment', 100, 'plaid', ?)`);
    const id = account.run("Real Brokerage", item).lastInsertRowid;
    account.run("Unsynced IRA", item);
    const security = db.prepare(`INSERT INTO securities (plaid_security_id, ticker, name, type, is_cash_equivalent)
      VALUES (?, ?, ?, ?, ?)`);
    const holding = db.prepare("INSERT INTO holdings (account_id, security_id, quantity, price, value, cost_basis) VALUES (?, ?, 1, ?, ?, ?)");
    for (const [key, ticker, type, cash, value, basis] of [
      ["coin", "BTC", "cryptocurrency", 0, 60, 0], ["sweep", null, "mutual fund", 1, 40, null],
      ["odd", null, null, 0, 0, null], ["short", "SHRT", "derivative", 0, -10, null],
    ]) holding.run(id, security.run(`fixture-${key}`, ticker, `Fixture ${key}`, type, cash).lastInsertRowid, value, value, basis);

    const data = await request("investments");
    assert.equal(data.demo, false);
    assert.deepEqual(data.accounts.map(row => [row.name, row.holdingsCount]), [["Real Brokerage", 4], ["Unsynced IRA", 0]]);
    assert.equal(data.totalValue, 90);
    assert.deepEqual(data.allocation.assetClass.map(row => [row.name, row.percent]), [["Crypto", 60], ["Cash", 40]]);
    assert.deepEqual(data.gains, { unrealized: 60, costBasis: 0, coveredValue: 60 });
    assert.deepEqual(data.holdings.map(row => [row.name, row.percent, row.gain]),
      [["Fixture coin", 60, 60], ["Fixture sweep", 40, null], ["Fixture odd", 0, null], ["Fixture short", 0, null]]);

    await request("sync", "POST", { action: "disconnect_plaid", itemId: item });
    assert.equal(db.prepare("SELECT COUNT(*) FROM securities").pluck().get(), demoSecurities);
    assert.equal((await request("investments")).totalValue, 139101.55);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("investment connection metadata is reported without counting balance-only accounts as holdings", async () => {
  const db = new Database(join(dir, "test.db"));
  const bankItem = "fixture-banking-only";
  const investmentItem = "fixture-investments";
  const syncedAt = "2026-01-03T00:00:00.000Z";
  try {
    const item = db.prepare(`INSERT INTO plaid_items
      (item_id, institution_name, access_token, product, mode, status, last_error_code, last_synced_at)
      VALUES (?, 'Fixture', '', ?, 'sandbox', ?, ?, ?)`);
    item.run(bankItem, "transactions", "active", null, syncedAt);
    item.run(investmentItem, "investments", "sync_error", "PRODUCT_NOT_READY", null);
    const account = db.prepare(`INSERT INTO accounts (name, institution, type, balance, source, plaid_item_id)
      VALUES (?, 'Fixture', 'investment', ?, ?, ?)`);
    const banking = account.run("Banking only", 900, "plaid", bankItem).lastInsertRowid;
    const broker = account.run("Investments linked", 100, "plaid", investmentItem).lastInsertRowid;
    const manual = account.run("Manual investment", null, "manual", null).lastInsertRowid;
    const security = db.prepare("INSERT INTO securities (name, type) VALUES ('Fixture stock', 'equity')").run().lastInsertRowid;
    try {
      db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, price, value, cost_basis)
        VALUES (?, ?, 1, 100, 100, 70)`).run(broker, security);
      const data = await request("investments");
      assert.deepEqual(data.accounts.map(({ name, balance, plaidProduct, plaidStatus, plaidErrorCode, lastSyncedAt, holdingsCount }) =>
        [name, balance, plaidProduct, plaidStatus, plaidErrorCode, lastSyncedAt, holdingsCount]), [
        ["Banking only", 900, "transactions", "active", null, syncedAt, 0],
        ["Investments linked", 100, "investments", "sync_error", "PRODUCT_NOT_READY", null, 1],
        ["Manual investment", null, null, null, null, null, 0],
      ]);
      assert.equal(data.totalValue, 100);
      assert.deepEqual(data.gains, { unrealized: 30, costBasis: 70, coveredValue: 100 });
      assert.deepEqual(data.holdings.map(({ name, accounts }) => [name, accounts]), [["Fixture stock", ["Investments linked"]]]);
      assert.deepEqual(data.allocation, {
        assetClass: [{ name: "Equities", value: 100, percent: 100 }],
        account: [{ name: "Investments linked", value: 100, percent: 100 }],
      });
      assert.deepEqual(data.concentration, { top1: 100, top3: 100, top5: 100, top10: 100 });

      const filtered = await request(`investments?accountId=${banking}`);
      assert.equal(filtered.totalValue, 0);
      assert.equal(filtered.gains, null);
      assert.deepEqual(filtered.holdings, []);
      assert.deepEqual(filtered.allocation, { assetClass: [], account: [] });
      assert.deepEqual(filtered.concentration, { top1: 0, top3: 0, top5: 0, top10: 0 });
      assert.deepEqual((await request("sync")).items.filter(row => [bankItem, investmentItem].includes(row.item_id))
        .map(row => [row.item_id, row.product]), [[bankItem, "transactions"], [investmentItem, "investments"]]);
    } finally {
      db.prepare("DELETE FROM holdings WHERE security_id=?").run(security);
      db.prepare("DELETE FROM securities WHERE id=?").run(security);
      db.prepare("DELETE FROM accounts WHERE id IN (?, ?, ?)").run(banking, broker, manual);
    }
  } finally {
    db.prepare("DELETE FROM plaid_items WHERE item_id IN (?, ?)").run(bankItem, investmentItem);
    db.close();
  }
});

test("opening a database without holdings tables adds demo positions once", async () => {
  await stopServer();
  const db = new Database(join(dir, "test.db"));
  try {
    db.exec("DROP TABLE holdings; DROP TABLE securities;");
    await startServer();
    assert.equal((await request("investments")).totalValue, 139101.55);
    const count = () => db.prepare("SELECT COUNT(*) FROM holdings").pluck().get();
    const before = count();
    await stopServer();
    await startServer();
    await request("investments");
    assert.equal(count(), before);
  } finally {
    db.close();
  }
});

test("opening a legacy accounts table widens its type constraint without losing rows or foreign keys", async () => {
  await stopServer();
  const db = new Database(join(dir, "test.db"));
  try {
    const transactions = db.prepare("SELECT id, account_id FROM transactions ORDER BY id").all();
    const accounts = db.prepare("SELECT * FROM accounts ORDER BY id").all();
    assert.ok(transactions.length);
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name='accounts'").get();
    db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      db.exec(sql.replace(/CREATE TABLE "?accounts"?/, "CREATE TABLE legacy_accounts")
        .replace(",'loan','property','other_asset','other_liability'", ""));
      db.exec("INSERT INTO legacy_accounts SELECT * FROM accounts; DROP TABLE accounts; ALTER TABLE legacy_accounts RENAME TO accounts;");
    })();
    assert.doesNotMatch(db.prepare("SELECT sql FROM sqlite_master WHERE name='accounts'").pluck().get(), /'loan'/);
    await startServer();
    await request("net-worth");
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name='accounts'").pluck().get(), /'loan'/);
    assert.deepEqual(db.prepare("SELECT * FROM accounts ORDER BY id").all(), accounts);
    assert.deepEqual(db.prepare("SELECT id, account_id FROM transactions ORDER BY id").all(), transactions);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    await stopServer();
    await startServer();
    await request("net-worth");
    assert.deepEqual(db.prepare("SELECT * FROM accounts ORDER BY id").all(), accounts);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("manual account CRUD validates inputs, preserves linked accounts, and reconciles net worth snapshots", async () => {
  const initial = await request("net-worth");
  assert.equal(initial.demo, true);
  assert.deepEqual(await request("accounts"), { accounts: [] });
  const input = { name: "My Home", institution: "Self-held", type: "property", balance: 250000 };
  for (const invalid of [{ name: " " }, { institution: "" }, { type: "bad" }, { balance: "42" }, { balance: null }, { type: "loan", balance: -1 }]) {
    await request("accounts", "POST", { ...input, ...invalid }, 400);
  }
  await request("accounts/abc", "PATCH", { balance: 50 }, 400);
  await request("accounts/999999", "DELETE", undefined, 404);
  const crossSite = await fetch(address + "/api/accounts", {
    method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
    body: JSON.stringify(input),
  });
  assert.equal(crossSite.status, 403);
  const db = new Database(join(dir, "test.db"));
  db.pragma("foreign_keys = ON");
  try {
    assert.ok(db.prepare("SELECT 1 FROM credit_cards WHERE points_seeded=1").get());
    const { account: home } = await request("accounts", "POST", input);
    assert.equal(home.source, "manual");
    assert.equal(db.prepare("SELECT COUNT(*) FROM credit_cards WHERE points_seeded=1").pluck().get(), 0);
    assert.equal((await request("transactions")).transactions.length, 0);
    const { account: loan } = await request("accounts", "POST", { name: "Mortgage", institution: "Bank", type: "loan", balance: 100000 });
    const { account: debt } = await request("accounts", "POST", { name: "Debt", institution: "Self-held", type: "other_liability", balance: 0 });
    assert.deepEqual((await request("accounts")).accounts.map(row => row.id), [debt.id, loan.id, home.id]);
    const check = async (assets, liabilities) => {
      const worth = await request("net-worth");
      const net = assets - liabilities;
      assert.deepEqual([worth.demo, worth.assetsTotal, worth.liabilitiesTotal, worth.netWorth], [false, assets, liabilities, net]);
      assert.equal(worth.assets[0].id, home.id);
      const month = new Date().toISOString().slice(0, 7);
      assert.deepEqual(worth.history.find(row => row.month === month), { month, assets, liabilities, net_worth: net });
    };
    await check(250000, 100000);
    await request("accounts/" + loan.id, "PATCH", { balance: -5 }, 400);
    await request("accounts/" + loan.id, "PATCH", { balance: 97500 });
    await check(250000, 97500);
    const linked = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES ('Linked', 'Bank', 'checking', 'plaid')").run().lastInsertRowid;
    await request("accounts/" + linked, "PATCH", { balance: 50 }, 403);
    await request("accounts/" + linked, "DELETE", undefined, 403);
    db.prepare("DELETE FROM accounts WHERE id=?").run(linked);
    const { lastInsertRowid: tx } = db.prepare(
      "INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source) VALUES (?, '2025-01-01', 'Fixture', '', 5, 'Shopping', 'Shopping', 'manual')"
    ).run(loan.id);
    await request("accounts/" + loan.id, "DELETE", undefined, 409);
    db.prepare("DELETE FROM transactions WHERE id=?").run(tx);
    await request("accounts/" + loan.id, "DELETE");
    assert.deepEqual((await request("net-worth")).liabilities.map(row => row.id), [debt.id]);
    await check(250000, 0);
    await request("accounts/" + debt.id, "DELETE");
    await request("accounts/" + home.id, "DELETE");
    assert.deepEqual(await request("accounts"), { accounts: [] });
    assert.equal(db.prepare("SELECT net_worth FROM net_worth_snapshots WHERE source='real' ORDER BY month DESC").pluck().get(), 0);
  } finally {
    db.close();
  }
});

test("exports use active transaction filters and report periods and produce safe downloadable CSV and JSON", async () => {
  async function download(type, format, query = "") {
    const res = await fetch(address + "/api/export?type=" + type + "&format=" + format + query);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Disposition"), 'attachment; filename="' + type + "." + format + '"');
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("Content-Type"), format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
    return format === "csv" ? res.text() : res.json();
  }
  await request("export?type=unknown&format=csv", "GET", undefined, 400);
  await request("export?type=transactions&format=xml", "GET", undefined, 400);
  await request("export?type=transactions&format=csv&month=bad", "GET", undefined, 400);
  await request("export?type=dashboard&format=json&year=2025&range=all", "GET", undefined, 400);
  const db = new Database(join(dir, "test.db"));
  db.pragma("foreign_keys = ON");
  try {
    const { account } = await request("accounts", "POST", { name: "+Cash Box", institution: "@Home", type: "cash", balance: 900 });
    const insert = db.prepare(`INSERT INTO transactions
      (account_id, date, merchant_name, description, amount, category, original_category, source, notes, is_transfer)
      VALUES (?, ?, ?, ?, ?, 'Shopping', 'Shopping', 'csv', ?, ?)`);
    const id = insert.run(account.id, "2025-01-02", "=1+1", 'Export "fixture",\nnext line', -42.5, "\tReview", 0).lastInsertRowid;
    insert.run(account.id, "2025-02-01", "Different month", "Export fixture", 21, "Omit month", 0);
    insert.run(account.id, "2025-01-20", "Hidden transfer", "Export fixture", 30, "Omit transfer", 1);
    const tag = db.prepare("INSERT INTO tags (source, name, name_key) VALUES ('real', '-fixture', '-fixture')").run().lastInsertRowid;
    db.prepare("INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)").run(id, tag);
    const params = "&month=2025-01&category=Shopping&accountId=" + account.id + "&search=export&review=true";
    const json = await download("transactions", "json", params + "&tag=" + tag);
    assert.deepEqual(json, (await request("transactions?" + params + "&tag=" + tag)).transactions);
    assert.deepEqual(json.map(row => row.id), [id]);
    const csv = await download("transactions", "csv", params);
    assert.match(csv, /\r\n2025-01-02,'=1\+1,"Export ""fixture"",\nnext line",Shopping,'\+Cash Box,-42\.5,Inflow,0,0,0,0,'-fixture,'\tReview\r\n$/);
    assert.doesNotMatch(csv, /Omit|demo/);
    assert.match(await download("transactions", "csv", params + "&includeHidden=true"), /Hidden transfer/);
    assert.deepEqual(await download("transactions", "json", "&month=2024-01"), []);
    assert.equal((await download("transactions", "csv", "&month=2024-01")).split("\r\n").length, 2);
    for (const query of ["month=2025-01", "year=2025", "range=all"]) {
      assert.deepEqual(await download("dashboard", "json", "&" + query), await request("dashboard?" + query));
    }
    const dashboardCsv = await download("dashboard", "csv", "&month=2025-01");
    assert.match(dashboardCsv, /Summary KPIs[\s\S]+Period,2025-01[\s\S]+Spend by Category[\s\S]+Monthly Trend[\s\S]+2025-01/);
    assert.deepEqual(await download("net-worth", "json"), await request("net-worth"));
    const worth = await download("net-worth", "csv");
    assert.match(worth, /Net Worth,900[\s\S]+Accounts[\s\S]+Asset,'\+Cash Box,'@Home,cash,900,manual[\s\S]+Monthly History/);
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account.id);
    db.prepare("DELETE FROM tags WHERE id=?").run(tag);
    await request("accounts/" + account.id, "DELETE");
  } finally {
    db.close();
  }
});

test("a CSV refund hides both sides from activity, review, spending, exports, and existing large charge alerts", async () => {
  const db = new Database(join(dir, "test.db"));
  const merchant = "Guitar Center Return Test";
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const find = async (filters = "") => (await request(`transactions?search=${encodeURIComponent(merchant)}${filters}`)).transactions;
  const upload = type => request("import/csv", "POST", { source: "apple_card", csvText: [
    "Transaction Date,Description,Merchant,Category,Type,Amount (USD)",
    `${today},Retail,${type === "Refund" ? merchant.toUpperCase() : merchant},Shopping,${type},2524`,
  ].join("\n") });
  const flagTitle = `Unusually large charge at ${merchant}`;
  const hasAlert = async () => (await request("alerts")).alerts.some(alert => alert.title === flagTitle);
  const { account } = await request("accounts", "POST", { name: "Return Test Cash", institution: "Fixture", type: "cash", balance: 0 });
  const base = await request(`dashboard?month=${month}`);
  const { settings } = await request("alerts");
  try {
    await request("alerts", "PATCH", { spending_spike_enabled: true, large_charge_dollars: 2500 });
    assert.deepEqual(await upload("Purchase"), { imported: 1, skipped: 0, hidden: 0, skippedReasons: [] });
    const [purchase] = await find();
    assert.equal(purchase.amount, 2524);
    assert.ok(purchase.estimated_points > 0);
    assert.ok(purchase.reviewReasons.includes("Large amount"));
    assert.equal((await find("&review=true")).length, 1);
    assert.equal((await request(`dashboard?month=${month}`)).kpis.spending, base.kpis.spending + 2524);
    assert.equal(await hasAlert(), true);

    assert.deepEqual(await upload("Refund"), { imported: 1, skipped: 0, hidden: 1, skippedReasons: [] });
    assert.deepEqual(await find(), []);
    assert.deepEqual(await find("&includeHidden=true"), []);
    assert.deepEqual(await find("&review=true&includeReturned=true"), []);
    assert.deepEqual(await request(`export?type=transactions&format=json&search=${encodeURIComponent(merchant)}`), []);
    const [refund, pairedPurchase] = await find("&includeReturned=true");
    assert.deepEqual([refund.amount, refund.return_pair_id, pairedPurchase.return_pair_id], [-2524, purchase.id, refund.id]);
    for (const row of [refund, pairedPurchase]) {
      assert.equal(row.is_returned, 1);
      assert.equal(row.estimated_points, 0);
      assert.deepEqual(row.reviewReasons, []);
    }
    const report = await request(`dashboard?month=${month}`);
    assert.equal(report.kpis.spending, base.kpis.spending);
    assert.equal(report.hidden.count, base.hidden.count + 2);
    assert.equal(await hasAlert(), false);

    const path = `transactions/${purchase.id}`;
    assert.deepEqual(await request(path, "PATCH", { is_returned: "false" }, 400), { error: "is_returned must be true, false, or null." });
    const { transaction: restored } = await request(path, "PATCH", { is_returned: false });
    assert.deepEqual([restored.is_returned, restored.returned_override, restored.return_pair_id, restored.estimated_points],
      [0, 0, null, purchase.estimated_points]);
    assert.equal((await find()).length, 2);
    await request(path, "PATCH", { is_returned: true });
    assert.deepEqual((await find()).map(row => row.id), [refund.id]);
    const manual = (await find("&includeReturned=1")).find(row => row.id === purchase.id);
    assert.deepEqual([manual.is_returned, manual.returned_override, manual.return_pair_id], [1, 1, null]);
    await request(path, "PATCH", { is_returned: false });
    assert.equal((await find()).length, 2);
    await request(path, "PATCH", { is_returned: null });
    assert.deepEqual(await find(), []);
  } finally {
    db.prepare("DELETE FROM alerts WHERE title=?").run(flagTitle);
    db.prepare("DELETE FROM transactions WHERE merchant_name=? COLLATE NOCASE").run(merchant);
    db.close();
    await request("alerts", "PATCH", { spending_spike_enabled: settings.spending_spike_enabled, large_charge_dollars: settings.large_charge_dollars });
    await request(`accounts/${account.id}`, "DELETE");
  }
});

test("startup backfills legacy returns one-to-one without pairing different accounts, amounts, dates, merchants, or data scopes", async () => {
  await stopServer();
  const db = new Database(join(dir, "test.db"));
  const addAccount = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES (?, 'Fixture', 'credit', 'manual')");
  const account = addAccount.run("Return Matcher Card").lastInsertRowid;
  const otherAccount = addAccount.run("Other Return Matcher Card").lastInsertRowid;
  const add = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, 'Return matcher fixture', ?, 'Shopping', 'Shopping', ?)`);
  try {
    db.exec("ALTER TABLE transactions DROP COLUMN is_returned; ALTER TABLE transactions DROP COLUMN returned_override; ALTER TABLE transactions DROP COLUMN return_pair_id;");
    const first = add.run(account, "2026-08-10", "Return Matcher Test", 250, "csv").lastInsertRowid;
    const second = add.run(account, "2026-08-11", "Return Matcher Test", 250, "plaid").lastInsertRowid;
    const refund = add.run(account, "2026-08-12", " RETURN MATCHER TEST ", -250, "csv").lastInsertRowid;
    const nonmatches = [
      add.run(otherAccount, "2026-08-12", "Return Matcher Test", -250, "csv").lastInsertRowid,
      add.run(account, "2026-08-12", "Return Matcher Test", -249.99, "csv").lastInsertRowid,
      add.run(account, "2026-11-10", "Return Matcher Test", -250, "csv").lastInsertRowid,
      add.run(account, "2026-08-12", "Other Return Matcher Test", -250, "csv").lastInsertRowid,
      add.run(account, "2026-08-11", "Return Matcher Test", -250, "demo").lastInsertRowid,
    ];
    await startServer();
    const rows = (await request("transactions?search=Return+matcher+fixture&includeReturned=1")).transactions;
    assert.equal(rows.find(row => row.id === first).return_pair_id, refund);
    assert.equal(rows.find(row => row.id === refund).return_pair_id, first);
    const read = db.prepare("SELECT is_returned, return_pair_id FROM transactions WHERE id=?");
    for (const id of [second, ...nonmatches]) assert.deepEqual(read.get(id), { is_returned: 0, return_pair_id: null });
  } finally {
    db.prepare("DELETE FROM transactions WHERE description='Return matcher fixture'").run();
    db.prepare("DELETE FROM accounts WHERE id IN (?, ?)").run(account, otherAccount);
    db.close();
  }
});

test("Venmo payments stay visible unless manually excluded while credit and checking store returns pair", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare("INSERT INTO accounts (name, institution, type, source) VALUES (?, 'Fixture', ?, ?)");
  const fixtures = [
    [account.run("Venmo P2P Test", "cash", "venmo").lastInsertRowid, "venmo", "P2P Payment Test"],
    [account.run("Store Returns Card", "credit", "plaid").lastInsertRowid, "plaid", "Card Store Return Test"],
    [account.run("Store Returns Bank", "checking", "plaid").lastInsertRowid, "plaid", "Bank Store Return Test"],
  ];
  const add = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, ?, 'Return account fixture', ?, 'Shopping', 'Shopping', ?)`);
  try {
    const [venmo, card, checking] = fixtures.map(([id, source, merchant]) => [
      add.run(id, "2026-08-10", merchant, 70, source).lastInsertRowid,
      add.run(id, "2026-08-11", merchant, -70, source).lastInsertRowid,
    ]);
    const path = `transactions/${venmo[0]}`;
    await request(path, "PATCH", { is_returned: null });
    const read = db.prepare("SELECT is_returned, return_pair_id FROM transactions WHERE id=?");
    for (const id of venmo) assert.deepEqual(read.get(id), { is_returned: 0, return_pair_id: null });
    for (const [purchase, refund] of [card, checking]) {
      assert.deepEqual(read.get(purchase), { is_returned: 1, return_pair_id: refund });
      assert.deepEqual(read.get(refund), { is_returned: 1, return_pair_id: purchase });
    }
    await request(path, "PATCH", { is_returned: true });
    assert.deepEqual(read.get(venmo[0]), { is_returned: 1, return_pair_id: null });
    assert.deepEqual(read.get(venmo[1]), { is_returned: 0, return_pair_id: null });
  } finally {
    db.prepare("DELETE FROM transactions WHERE description='Return account fixture'").run();
    db.prepare("DELETE FROM accounts WHERE id IN (?, ?, ?)").run(...fixtures.map(([id]) => id));
    db.close();
  }
});

test("earliest eligible refunds cancel both purchases when the older purchase cannot use the later refund", async () => {
  const db = new Database(join(dir, "test.db"));
  const account = db.prepare(`INSERT INTO accounts (name, institution, type, source)
    VALUES ('Overlapping Returns Card', 'Fixture', 'credit', 'manual')`).run().lastInsertRowid;
  const add = db.prepare(`INSERT INTO transactions (account_id, date, merchant_name, description, amount, category, original_category, source)
    VALUES (?, ?, 'Overlapping Return Test', 'Overlapping return fixture', ?, 'Shopping', 'Shopping', 'plaid')`);
  try {
    const [earlier, later, firstRefund, secondRefund] = [
      ["2026-01-01", 80], ["2026-02-19", 80], ["2026-03-01", -80], ["2026-04-10", -80],
    ].map(([date, amount]) => add.run(account, date, amount).lastInsertRowid);
    await request(`transactions/${earlier}`, "PATCH", { is_returned: null });
    const query = `transactions?accountId=${account}`;
    assert.deepEqual((await request(query)).transactions, []);
    const rows = (await request(query + "&includeReturned=true")).transactions;
    assert.deepEqual(rows.map(row => [row.id, row.return_pair_id]), [
      [secondRefund, later], [firstRefund, earlier], [later, secondRefund], [earlier, firstRefund],
    ]);
  } finally {
    db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
    db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    db.close();
  }
});

test("the wallet adds catalog cards and copies, validates custom cards, and retains transactions on removal", async () => {
  const initial = await request("cards");
  const existing = new Set(initial.cards.map(card => card.id));
  const db = new Database(join(dir, "test.db"));
  let account;
  try {
    for (const template of initial.catalog) {
      const { card } = await request("cards", "POST", { catalog_slug: template.slug }, 201);
      assert.equal(card.catalog_slug, template.slug);
      assert.equal(card.name, template.name);
      assert.equal(card.manual_points_balance, 0);
      assert.equal(Object.keys(card.categoryRules).length, 14);
      assert.deepEqual(card.earning_rules, template.earning_rules);
      assert.deepEqual(card.statement_credits, template.statement_credits);
      await request(`cards/${card.id}`, "DELETE");
    }
    const { card: first } = await request("cards", "POST", { catalog_slug: "citi-double-cash" }, 201);
    const { card: second } = await request("cards", "POST", { catalog_slug: "citi-double-cash" }, 201);
    assert.notEqual(first.slug, second.slug);
    assert.equal(first.catalog_slug, second.catalog_slug);
    assert.equal(second.categoryRules["Everything Else"].rate, 2);
    await request("cards", "POST", { catalog_slug: "missing-template" }, 404);
    await request("cards", "POST", {}, 400);
    await request("cards", "POST", { catalog_slug: "citi-double-cash", name: "Mixed payload" }, 400);

    const input = { name: "Community Rewards", issuer: "Neighborhood Bank", annual_fee: 49,
      points_currency: "Community Points", cpp_cents: 1.25, color: "#123456",
      earning_rules: { base: 1.5, categories: { Dining: 3, Transit: 4 } },
      statement_credits: [{ name: "Market Credit", amount: 25 }],
      perks: [{ name: "Purchase protection", category: "Protection", detail: "See issuer terms." }] };
    for (const invalid of [{ name: " " }, { annual_fee: -5 }, { color: "blue" },
      { earning_rules: { base: 1, categories: { Invalid: 3 } } }, { earning_rules: { base: "1" } },
      { statement_credits: [{ name: "Credit", amount: 5, used: 6 }] }, { perks: [{}] }]) {
      await request("cards", "POST", { ...input, ...invalid }, 400);
    }
    const { card } = await request("cards", "POST", input, 201);
    assert.equal(card.catalog_slug, null);
    assert.deepEqual(card.statement_credits, [{ name: "Market Credit", amount: 25, used: 0 }]);
    assert.equal(card.categoryRules["Transit/Rideshare"].rate, 4);
    assert.equal(card.categoryRules["Everything Else"].rate, 1.5);
    assert.deepEqual(card.perks, input.perks);
    account = db.prepare("INSERT INTO accounts (name, institution, type, source, card_id) VALUES ('Wallet Test', 'Bank', 'credit', 'test', ?)")
      .run(card.id).lastInsertRowid;
    const { lastInsertRowid: transaction } = db.prepare(`INSERT INTO transactions
      (account_id, date, merchant_name, description, amount, category, original_category, card_id, estimated_points, source)
      VALUES (?, '2026-12-10', 'Rail Transit', '', 10, 'Travel', 'Travel', ?, 40, 'test')`).run(account, card.id);
    await request("cards/overrides", "PATCH", { card_id: card.id, category: "Dining", rate: 5 });
    const { card: edited } = await request("cards", "PATCH", { id: card.id, name: "My Community Card",
      issuer: "Community Bank", annual_fee: 20, cpp_cents: 2, points_currency: "Miles", color: "#224466",
      manual_points_balance: 100, earning_rules: { base: 2, categories: { Transit: 6, Streaming: 4 } },
      statement_credits: [{ name: "Market Credit", amount: 30, used: 10 }], perks: [] });
    assert.deepEqual([edited.name, edited.issuer, edited.annual_fee, edited.cpp_cents, edited.points_currency, edited.color],
      ["My Community Card", "Community Bank", 20, 2, "Miles", "#224466"]);
    assert.equal(edited.estimated_points, 60);
    assert.equal(edited.manual_value, 2);
    assert.deepEqual(edited.statement_credits, [{ name: "Market Credit", amount: 30, used: 10 }]);
    assert.deepEqual(edited.perks, []);
    assert.equal(edited.categoryRules["Streaming/Subscriptions"].rate, 4);
    await request("cards", "PATCH", { id: card.id, earning_rules: { base: -1 } }, 400);
    assert.deepEqual((await request("cards")).cards.find(row => row.id === card.id), edited);
    assert.deepEqual(await request(`cards?id=${card.id}`, "DELETE"), { deleted: true });
    assert.deepEqual(db.prepare("SELECT card_id, amount, estimated_points FROM transactions WHERE id=?").get(transaction),
      { card_id: null, amount: 10, estimated_points: 0 });
    assert.equal(db.prepare("SELECT card_id FROM accounts WHERE id=?").pluck().get(account), null);
    assert.equal((await request(`transactions?accountId=${account}`)).transactions[0].id, transaction);
    assert.equal((await request("cards")).ruleOverrides.some(row => row.card_id === card.id), false);
    await request(`cards/${card.id}`, "DELETE", undefined, 404);
    await request("cards", "DELETE", { id: "invalid" }, 400);
  } finally {
    if (account) {
      db.prepare("DELETE FROM transactions WHERE account_id=?").run(account);
      db.prepare("DELETE FROM accounts WHERE id=?").run(account);
    }
    db.close();
    for (const card of (await request("cards")).cards) {
      if (!existing.has(card.id)) await request(`cards/${card.id}`, "DELETE");
    }
  }
});

test("credit account links are scoped, backfill rewards, and can be switched or cleared", async () => {
  const { cards, creditAccounts: initialAccounts } = await request("cards");
  const gold = cards.find(card => card.catalog_slug === "amex-gold");
  const sapphire = cards.find(card => card.catalog_slug === "chase-sapphire-reserve");
  const db = new Database(dbPath);
  const fixtureAccounts = [];
  try {
    const { account: manual } = await request("accounts", "POST", {
      name: "Manual credit fixture", institution: "Local Bank", type: "credit", balance: 0,
    }, 200);
    fixtureAccounts.push(manual.id);
    const insertAccount = db.prepare("INSERT INTO accounts (name, institution, type, mask, source) VALUES (?, 'Test Bank', ?, ?, 'plaid')");
    const { lastInsertRowid: plaid } = insertAccount.run("Credit fixture", "credit", "1234");
    const { lastInsertRowid: checking } = insertAccount.run("Checking fixture", "checking", null);
    fixtureAccounts.push(plaid, checking);
    const insertTxn = db.prepare(`INSERT INTO transactions
      (account_id, date, merchant_name, description, amount, category, original_category, is_returned, source)
      VALUES (?, '2027-05-01', ?, '', 10, 'Dining', 'Dining', ?, 'plaid')`);
    insertTxn.run(plaid, "Dinner", 0);
    insertTxn.run(plaid, "Returned dinner", 1);
    insertTxn.run(checking, "Another account", 0);
    const { creditAccounts, cards: beforeLink } = await request("cards");
    const accountLink = { id: plaid, name: "Credit fixture", institution_name: "Test Bank", mask: "1234", card_id: null, source: "plaid" };
    assert.deepEqual(creditAccounts.find(account => account.id === plaid), accountLink);
    assert.ok(creditAccounts.some(account => account.id === manual.id && account.source === "manual"));
    assert.ok(creditAccounts.every(account => account.id !== checking && account.source !== "demo"));

    const rows = id => db.prepare("SELECT card_id, estimated_points FROM transactions WHERE account_id=? ORDER BY id").all(id);
    const accountCard = id => db.prepare("SELECT card_id FROM accounts WHERE id=?").pluck().get(id);
    const patch = (id, cardId, status = 200) => request(`accounts/${id}`, "PATCH", { card_id: cardId }, status);
    await patch(checking, String(gold.id), 400);
    await patch(Number.MAX_SAFE_INTEGER, String(gold.id), 404);
    await patch(plaid, String(Number.MAX_SAFE_INTEGER), 404);
    await patch(plaid, gold.id, 400);
    const demoAccount = initialAccounts.find(account => account.source === "demo");
    if (demoAccount) await patch(demoAccount.id, String(gold.id), 404);
    assert.equal(accountCard(plaid), null);

    assert.deepEqual(await patch(plaid, String(gold.id)), { account: { ...accountLink, card_id: gold.id } });
    assert.equal(accountCard(plaid), gold.id);
    assert.deepEqual(rows(plaid), [{ card_id: gold.id, estimated_points: 40 }, { card_id: gold.id, estimated_points: 0 }]);
    const linked = await request("cards");
    assert.equal(linked.creditAccounts.find(account => account.id === plaid).card_id, gold.id);
    assert.equal(linked.cards.find(card => card.id === gold.id).estimated_points,
      beforeLink.find(card => card.id === gold.id).estimated_points + 40);
    await patch(plaid, String(sapphire.id));
    assert.deepEqual(rows(plaid), [{ card_id: sapphire.id, estimated_points: 30 }, { card_id: sapphire.id, estimated_points: 0 }]);
    await patch(manual.id, String(gold.id));
    assert.equal(accountCard(manual.id), gold.id);
    await patch(manual.id, null);
    assert.equal(accountCard(manual.id), null);

    assert.deepEqual(await patch(plaid, null), { account: accountLink });
    assert.equal(accountCard(plaid), null);
    assert.deepEqual(rows(plaid), [{ card_id: null, estimated_points: 0 }, { card_id: null, estimated_points: 0 }]);
    assert.deepEqual(rows(checking), [{ card_id: null, estimated_points: 0 }]);

    const upload = (day, reference) => request("import/csv", "POST", {
      source: "custom", accountName: "Wallet link CSV fixture",
      csvText: `Post Date,Payee,Amount (USD),Category,Reference\n2027/05/${day},Dinner,10,Dining,${reference}`,
    });
    assert.equal((await upload("01", "first")).imported, 1);
    const csv = db.prepare("SELECT id FROM accounts WHERE source='custom' AND name='Wallet link CSV fixture'").pluck().get();
    fixtureAccounts.push(csv);
    await patch(csv, String(gold.id));
    assert.equal((await upload("02", "second")).imported, 1);
    assert.deepEqual(rows(csv), [{ card_id: gold.id, estimated_points: 40 }, { card_id: gold.id, estimated_points: 40 }]);
    await patch(csv, null);
    assert.equal((await upload("03", "third")).imported, 1);
    assert.deepEqual(rows(csv), Array(3).fill({ card_id: null, estimated_points: 0 }));
  } finally {
    for (const id of fixtureAccounts) {
      db.prepare("DELETE FROM transactions WHERE account_id=?").run(id);
      db.prepare("DELETE FROM accounts WHERE id=?").run(id);
    }
    db.close();
  }
});

test("Plaid matches new accounts and sync preserves existing links and manual unlinks", async () => {
  const require = createRequire(import.meta.url);
  const modules = new Map();
  const plaidAccount = account_id => ({
    account_id, name: "Sapphire Reserve", type: "credit", subtype: "credit card", balances: { current: 25, limit: 1000 },
  });
  const linkedId = "plaid-linked-fixture";
  const unlinkedId = "plaid-unlinked-fixture";
  const plaid = {
    ...require("plaid"),
    PlaidApi: class {
      async accountsGet() {
        return { data: { accounts: [plaidAccount(linkedId), plaidAccount(unlinkedId)] } };
      }
      async transactionsSync({ cursor }) {
        const accounts = cursor ? [unlinkedId] : [linkedId, unlinkedId];
        return { data: {
          added: accounts.map(id => ({
            account_id: id, transaction_id: cursor ? `later-purchase-${id}` : `purchase-${id}`, date: "2027-05-01", amount: 10,
            name: "Restaurant", personal_finance_category: { detailed: "FOOD_AND_DRINK_RESTAURANTS" },
          })), modified: [], removed: [], has_more: false, next_cursor: "next-cursor",
        } };
      }
    },
  };
  function load(name) {
    if (modules.has(name)) return modules.get(name);
    const exports = {};
    modules.set(name, exports);
    const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    new Function("require", "exports", outputText)(id => id === "plaid" ? plaid :
      id.startsWith("./") ? load(id.slice(2)) : require(id), exports);
    return exports;
  }
  const fixtureDir = mkdtempSync(join(dir, "plaid-preserves-card-"));
  const previous = process.env.FINANCES_DB_PATH;
  const envId = process.env.PLAID_CLIENT_ID;
  const envSecret = process.env.PLAID_SECRET;
  let db;
  try {
    process.env.FINANCES_DB_PATH = join(fixtureDir, "fixture.db");
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
    db = load("db").getDb();
    const { syncWithPlaid } = load("plaid");
    const encrypted = encryptSecret("fixture-token", db.name);
    db.prepare("INSERT INTO plaid_settings (id, client_id, secret, env) VALUES (1, 'fixture-client', ?, 'sandbox')").run(encrypted);
    db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
      VALUES ('fixture-item', 'Fixture Bank', ?, 'transactions', 'sandbox')`).run(encrypted);
    const cardId = slug => db.prepare("SELECT id FROM credit_cards WHERE slug=?").pluck().get(slug);
    const gold = cardId("amex-gold");
    const sapphire = cardId("chase-sapphire-reserve");
    const insert = db.prepare(`INSERT INTO accounts (plaid_account_id, plaid_item_id, name, institution, type, source, card_id)
      VALUES (?, 'fixture-item', 'Sapphire Reserve', 'Fixture Bank', 'credit', 'plaid', ?)`);
    insert.run(linkedId, gold);

    assert.deepEqual(await syncWithPlaid(db), { mode: "sandbox", synced: 2, items: 1, failed: 0 });
    const link = id => db.prepare("SELECT card_id FROM accounts WHERE plaid_account_id=?").pluck().get(id);
    assert.equal(link(linkedId), gold);
    assert.equal(link(unlinkedId), sapphire);
    const txn = id => db.prepare("SELECT card_id, estimated_points FROM transactions WHERE plaid_transaction_id=?").get(id);
    assert.deepEqual(txn(`purchase-${linkedId}`), { card_id: gold, estimated_points: 40 });
    assert.deepEqual(txn(`purchase-${unlinkedId}`), { card_id: sapphire, estimated_points: 30 });

    const accountId = db.prepare("SELECT id FROM accounts WHERE plaid_account_id=?").pluck().get(unlinkedId);
    load("cards").linkAccountToCard(db, String(accountId), null);
    assert.equal(link(unlinkedId), null);
    assert.deepEqual(await syncWithPlaid(db), { mode: "sandbox", synced: 1, items: 1, failed: 0 });
    assert.equal(link(unlinkedId), null);
    assert.deepEqual(txn(`purchase-${unlinkedId}`), { card_id: null, estimated_points: 0 });
    assert.deepEqual(txn(`later-purchase-${unlinkedId}`), { card_id: null, estimated_points: 0 });
  } finally {
    if (previous === undefined) delete process.env.FINANCES_DB_PATH; else process.env.FINANCES_DB_PATH = previous;
    if (envId === undefined) delete process.env.PLAID_CLIENT_ID; else process.env.PLAID_CLIENT_ID = envId;
    if (envSecret === undefined) delete process.env.PLAID_SECRET; else process.env.PLAID_SECRET = envSecret;
    db?.close();
    delete globalThis.financesDb;
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("deleting all starter cards leaves an empty wallet after restart and demo reset", async () => {
  assert.ok((await request("cards")).cards.some(card => card.catalog_slug === "amex-gold"));
  for (const card of (await request("cards")).cards) await request(`cards/${card.id}`, "DELETE");
  assert.deepEqual((await request("cards")).cards, []);
  await stopServer();
  await startServer();
  await request("sync", "POST", { action: "reset_demo" });
  const { cards, catalog, recommendations, ruleOverrides } = await request("cards");
  assert.deepEqual(cards, []);
  assert.equal(catalog.length, 16);
  assert.ok(recommendations.every(row => row.cards.length === 0));
  assert.deepEqual(ruleOverrides, []);
});

test("custom CSV uses automatic and explicit mappings, flips signs, and scopes duplicates by account", async () => {
  const upload = (csvText, options = {}, status = 200) => request("import/csv", "POST", { source: "custom", csvText, ...options }, status);
  const header = "Post Date,Payee,Amount (USD),Category,Reference";
  const automatic = `${header}\n2027/05/01,Coffee,12.50,Dining,ref-1\n05/02/27,Payroll,-100,Income,ref-2`;
  const success = imported => ({ imported, skipped: 0, hidden: 0, skippedReasons: [] });
  assert.deepEqual(await upload(header), success(0));
  const db = new Database(join(dir, "test.db"));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) FROM accounts WHERE source='custom'").pluck().get(), 0);
    assert.deepEqual(await upload(automatic), success(2));
    assert.deepEqual(await upload(automatic), { imported: 0, skipped: 2, hidden: 0, skippedReasons: [csvSkip("duplicate", [2, 3])] });
    assert.deepEqual(await upload(automatic, { accountName: " Travel ", accountType: "savings" }), success(2));
    const csvText = 'Vendor,Net,When,Bucket\nLunch,-8.90,03-May-2027,Dining\nPayroll,450,"May 4, 2027",Income';
    const options = { accountName: "Personal checking", accountType: "checking", mapping: {
      amountMode: "single", flipSign: true, merchant: 0, amount: 1, date: 2, category: 3,
    } };
    assert.deepEqual(await upload(csvText, options), success(2));
    assert.deepEqual(await upload(csvText, options), { imported: 0, skipped: 2, hidden: 0, skippedReasons: [csvSkip("duplicate", [2, 3])] });
    const split = [
      "Transaction Date,Details,Withdrawal,Deposit,Group",
      "2027-05-05,Train,-2.50,,Travel",
      "2027-05-06,Payroll,,75,Income",
    ].join("\n");
    assert.deepEqual(await upload(split, { accountName: "Cash", accountType: "cash" }), success(2));
    assert.deepEqual(db.prepare("SELECT name, type FROM accounts WHERE source='custom' ORDER BY id").all(), [
      { name: "Custom CSV", type: "credit" }, { name: "Travel", type: "savings" },
      { name: "Personal checking", type: "checking" }, { name: "Cash", type: "cash" },
    ]);
    assert.deepEqual(db.prepare(`SELECT date, merchant_name, amount, category FROM transactions
      WHERE source='custom' ORDER BY id`).all().map(Object.values), [
      ["2027-05-01", "Coffee", 12.5, "Dining"], ["2027-05-02", "Payroll", -100, "Income"],
      ["2027-05-01", "Coffee", 12.5, "Dining"], ["2027-05-02", "Payroll", -100, "Income"],
      ["2027-05-03", "Lunch", 8.9, "Dining"], ["2027-05-04", "Payroll", -450, "Income"],
      ["2027-05-05", "Train", 2.5, "Travel"], ["2027-05-06", "Payroll", -75, "Income"],
    ]);
    assert.match((await upload(csvText, {}, 400)).error, /Choose columns/);
    assert.match((await upload(csvText, { mapping: { ...options.mapping, date: 0 } }, 400)).error, /different column/);
    assert.match((await upload(automatic, { accountType: "loan" }, 400)).error, /account type/);
    assert.match((await upload("Date,Merchant,Amount\n\"unclosed", {}, 400)).error, /Unclosed quote/);
  } finally {
    db.close();
  }
});

test("custom CSV returns detailed skip reasons, original line numbers, and capped samples", async () => {
  const csvText = [
    "Transaction Date,Description,Amount,Status,ID",
    "2027-06-01,Purchase,12,Posted,one",
    "",
    "2027-02-30,Bad date,5,Posted,two",
    "2027-06-03,Blank,,Posted,three",
    "2027-06-04,Invalid,abc,Posted,four",
    "2027-06-05,Zero,0,Posted,five",
    '2027-06-06,"Pending\r\npayment",8,Pending,six',
    ...Array(7).fill("2027-06-01,Purchase,12,Posted,one"),
  ].join("\r\n");
  const result = await request("import/csv", "POST", { source: "custom", accountName: "Skip samples", csvText });
  assert.deepEqual(result, { imported: 1, skipped: 12, hidden: 0, skippedReasons: [
    { reason: "invalid_date", label: "Invalid date", count: 1, samples: [{ row: 4, detail: "Unrecognized date: 2027-02-30" }] },
    { reason: "invalid_amount", label: "Invalid or blank amount", count: 2, samples: [
      { row: 5, detail: "Amount is blank." }, { row: 6, detail: "Could not read amount: abc" },
    ] },
    { reason: "zero_amount", label: "Zero amount", count: 1, samples: [{ row: 7, detail: "Amount is zero." }] },
    { reason: "pending_status", label: "Pending or incomplete status", count: 1, samples: [{ row: 8, detail: "Status: Pending" }] },
    { ...csvSkip("duplicate", [10, 11, 12, 13, 14]), count: 7 },
  ] });
});

test("PDF previews without writing, imports into new or existing accounts, and preserves repeated transactions", async () => {
  const statement = statementPdf([
    "Statement Date: January 19, 2027", "01/12 COFFEE CAFE -$7.25", "01/12 COFFEE CAFE -$7.25",
    "01/13 DIRECT DEPOSIT $250.00", "01/14 Unreadable row",
  ]);
  const upload = async (action, options = {}, expected = 200, bytes = statement, headers) => {
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: "application/pdf" }), "statement.pdf");
    form.set("action", action);
    for (const [key, value] of Object.entries(options)) form.set(key, value);
    const res = await fetch(`${address}/api/import/pdf`, { method: "POST", body: form, headers });
    const body = await res.json();
    assert.equal(res.status, expected, JSON.stringify(body));
    return body;
  };
  const db = new Database(dbPath);
  const name = "PDF Import Fixture";
  const checking = { accountName: name, accountType: "checking", flipSign: "true" };
  try {
    const preview = await upload("preview");
    assert.deepEqual(preview.rows.map(row => row.amount), [-7.25, -7.25, 250]);
    assert.equal(preview.skippedReasons[0].reason, "invalid_amount");
    assert.equal(preview.skippedReasons[0].samples[0].row, 5);
    assert.equal(db.prepare("SELECT COUNT(*) FROM accounts WHERE source='pdf'").pluck().get(), 0);
    assert.match((await upload("import", { accountName: name, accountType: "bad" }, 400)).error, /account type/);
    assert.match((await upload("import", { accountId: "999999" }, 404)).error, /Account not found/);
    assert.match((await upload("preview", {}, 400, Buffer.from("not a PDF"))).error, /valid PDF/);
    assert.match((await upload("preview", {}, 403, statement, { "sec-fetch-site": "cross-site" })).error, /Cross-site/);
    assert.match((await upload("import", checking, 400, statementPdf(["Statement Date: January 19, 2027"]))).error, /No transaction rows/);
    assert.equal(db.prepare("SELECT COUNT(*) FROM accounts WHERE source='pdf'").pluck().get(), 0);

    const first = await upload("import", checking);
    assert.deepEqual([first.imported, first.skipped, first.hidden], [3, 1, 0]);
    const repeat = await upload("import", { accountId: first.accountId, flipSign: "false" });
    assert.deepEqual([repeat.imported, repeat.skipped], [0, 4]);
    assert.equal(repeat.skippedReasons.find(group => group.reason === "duplicate").count, 3);
    assert.equal((await upload("import", checking)).accountId, first.accountId);
    const other = await upload("import", { ...checking, accountName: name + " 2" });
    assert.notEqual(other.accountId, first.accountId);
    assert.equal(other.imported, 3);

    const { accounts } = await request("accounts?for=import");
    assert.ok(accounts.some(account => account.id === first.accountId && account.type === "checking"));
    assert.ok(!(await request("accounts")).accounts.some(account => account.id === first.accountId));
    const saved = db.prepare("SELECT amount, category, import_key FROM transactions WHERE account_id=? ORDER BY id").all(first.accountId);
    assert.deepEqual(saved.map(row => [row.amount, row.category]), [[7.25, "Dining"], [7.25, "Dining"], [-250, "Income"]]);
    assert.equal(new Set(saved.map(row => row.import_key)).size, 3);
  } finally {
    db.close();
  }
});
