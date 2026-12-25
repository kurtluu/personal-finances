import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
let snapshot;
const plaid = {
  ...require("plaid"),
  PlaidApi: class {
    async investmentsHoldingsGet({ access_token }) {
      assert.equal(access_token, "token");
      return { data: snapshot };
    }
  },
};
const modules = new Map();
function load(name) {
  if (modules.has(name)) return modules.get(name);
  const exports = {};
  modules.set(name, exports);
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  new Function("require", "exports", outputText)(
    id => id === "plaid" ? plaid : id.startsWith("./") ? load(id.slice(2)) : require(id), exports);
  return exports;
}

const { syncWithPlaid } = load("plaid");
const { encryptSecret } = load("crypto");
const { investments } = load("investments");

const account = id => ({ account_id: id, name: id, type: "investment", subtype: "brokerage", mask: null,
  balances: { current: 500, available: null, limit: null } });
const security = (id, ticker, type) => ({ security_id: id, ticker_symbol: ticker, name: ticker && `${ticker} name`, type,
  sector: null, is_cash_equivalent: null });
const position = (accountId, securityId, value, costBasis = null) => ({ account_id: accountId, security_id: securityId,
  quantity: 2, institution_price: value / 2, institution_value: value, cost_basis: costBasis });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "investments-test-"));
  Object.assign(process.env, { FINANCES_DB_PATH: join(dir, "db.sqlite"), PLAID_CLIENT_ID: "test", PLAID_SECRET: "test", PLAID_ENV: "sandbox" });
  const db = load("db").getDb();
  t.after(() => {
    db.close();
    delete globalThis.financesDb;
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare(`INSERT INTO plaid_items (item_id, institution_name, access_token, product, mode)
    VALUES ('item', 'Broker', ?, 'investments', 'sandbox')`).run(encryptSecret("token", db.name));
  return db;
}

test("Plaid investment sync stores a replaceable snapshot of securities and positions", async t => {
  const db = fixture(t);
  const plaidSecurities = () => db.prepare("SELECT plaid_security_id FROM securities WHERE plaid_security_id IS NOT NULL ORDER BY 1").pluck().all();

  snapshot = {
    accounts: [account("first"), account("second")],
    securities: [security("fund", "VTI", "etf"), security("stock", "ACME", "equity"), security("bare", null, null)],
    holdings: [position("first", "fund", 100, 80), position("second", "fund", 200), position("first", "stock", 50, 70),
      position("first", "stock", 25, 20), position("second", "bare", 25)],
  };
  assert.equal((await syncWithPlaid(db)).failed, 0);
  const data = investments(db, null);
  assert.equal(data.demo, false);
  assert.equal(data.totalValue, 400);
  assert.deepEqual(data.holdings.map(row => [row.ticker, row.name, row.assetClass, row.value, row.gain]), [
    ["VTI", "VTI name", "ETFs", 300, null],
    ["ACME", "ACME name", "Equities", 75, -15],
    [null, "Unnamed security", "Other", 25, null],
  ]);

  snapshot = { accounts: [account("first")], securities: [security("fund", "VTI", "etf")], holdings: [position("first", "fund", 120, 80)] };
  await syncWithPlaid(db);
  assert.equal(investments(db, null).totalValue, 120);
  assert.deepEqual(plaidSecurities(), ["fund"]);

  snapshot = { ...snapshot, holdings: [position("first", "missing", 1)] };
  await assert.rejects(syncWithPlaid(db), /Plaid sync failed/);
  assert.equal(investments(db, null).totalValue, 120);

  snapshot = { accounts: [account("first")], securities: [], holdings: [] };
  await syncWithPlaid(db);
  assert.equal(investments(db, null).totalValue, 0);
  assert.deepEqual(plaidSecurities(), []);
});

test("holdings merge the same security across accounts but not unrelated securities sharing a ticker", async t => {
  const db = fixture(t);
  snapshot = {
    accounts: [account("first"), account("second")],
    securities: [security("trust", "BTC", "etf"), security("trust-other-id", "BTC", "etf"), security("coin", "BTC", "cryptocurrency"),
      { ...security("namesake", "BTC", "etf"), name: "Another fund" }],
    holdings: [position("first", "trust", 100), position("second", "trust-other-id", 50), position("first", "coin", 30),
      position("second", "namesake", 20)],
  };
  await syncWithPlaid(db);
  const { holdings } = investments(db, null);
  assert.deepEqual(holdings.map(row => [row.name, row.assetClass, row.value, row.accounts.length]),
    [["BTC name", "ETFs", 150, 2], ["BTC name", "Crypto", 30, 1], ["Another fund", "ETFs", 20, 1]]);
  assert.equal(new Set(holdings.map(row => row.key)).size, 3);
});

test("same-named accounts keep separate allocations and labels", async t => {
  const db = fixture(t);
  const named = (id, mask) => ({ ...account(id), name: "Brokerage", mask });
  snapshot = {
    accounts: [named("first", "1111"), named("second", "2222"), named("third", null), named("fourth", null)],
    securities: [security("fund", "VTI", "etf")],
    holdings: [position("first", "fund", 40), position("second", "fund", 30), position("third", "fund", 20), position("fourth", "fund", 10)],
  };
  await syncWithPlaid(db);
  const data = investments(db, null);
  const names = data.accounts.map(row => row.name);
  assert.equal(new Set(names).size, 4);
  assert.deepEqual(names.slice(0, 2), ["Brokerage (•••• 1111)", "Brokerage (•••• 2222)"]);
  assert.deepEqual(data.allocation.account.map(row => [row.name, row.value]), names.map((name, i) => [name, 40 - 10 * i]));
  assert.deepEqual(data.holdings[0].accounts, names);
});

test("combined holdings show a weighted price while single positions keep the reported price", async t => {
  const db = fixture(t);
  snapshot = {
    accounts: [account("first"), account("second")],
    securities: [security("fund", "VTI", "etf"), security("bond", "NOTE", "fixed income")],
    holdings: [
      { ...position("first", "fund", 100), quantity: 1, institution_price: 100 },
      { ...position("second", "fund", 360), quantity: 3, institution_price: 120 },
      { ...position("first", "bond", 990), quantity: 1000, institution_price: 99 },
    ],
  };
  await syncWithPlaid(db);
  assert.deepEqual(investments(db, null).holdings.map(row => [row.ticker, row.quantity, row.price]),
    [["NOTE", 1000, 99], ["VTI", 4, 115]]);
});
