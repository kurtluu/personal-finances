import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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

const { projectBalances, projectIncome } = load("cash-flow");

test("daily balances carry forward and a card payment moves cash and debt by exactly the same amount", () => {
  const accounts = [
    { id: 1, type: "checking", balance: 40.01 },
    { id: 2, type: "checking", balance: 100 },
    { id: 3, type: "credit", balance: 160 },
    { id: 4, type: "credit", balance: null },
  ];
  const events = [
    { date: "2028-02-29", kind: "bill", amount: 15.05, accountId: 1 },
    { date: "2028-02-29", kind: "bill", amount: 2.09, accountId: 3 },
    { date: "2028-03-02", kind: "income", amount: 9.1, accountId: 2 },
    { date: "2028-03-02", kind: "payment", amount: 50.01, accountId: 3, fromAccountId: 1 },
    { date: "2028-03-02", kind: "payment", amount: 3, accountId: 4, fromAccountId: 2 },
  ];
  const { opening, daily } = projectBalances(accounts, events, "2028-02-28", 3);
  assert.deepEqual([opening.checking, opening.credit], [140.01, 160]);
  assert.deepEqual(daily.map(({ date, checking, credit }) => [date, checking, credit]), [
    ["2028-02-29", 124.96, 162.09], ["2028-03-01", 124.96, 162.09], ["2028-03-02", 81.05, 112.08],
  ]);
  assert.deepEqual(daily[2].balances, { 1: -25.05, 2: 106.1, 3: 112.08, 4: null });
  assert.equal(projectBalances([], events, "2028-02-28", 3).daily[0].checking, null);
});

test("income preserves semimonthly and month-end anchors, groups by deposit account, and ignores stale or one-off deposits", () => {
  const deposits = (accountId, name, dates, amount) => dates.map(date => ({ accountId, name, date, amount }));
  const income = projectIncome([
    ...deposits(1, "Payroll", ["2027-01-15", "2027-01-31", "2027-02-15", "2027-02-28"], 1000),
    ...deposits(1, "payroll", ["2027-02-28"], 50),
    ...deposits(2, "Payroll", ["2027-02-03", "2027-02-17", "2027-03-03"], 200),
    ...deposits(2, "Old job", ["2027-01-02", "2027-01-09", "2027-01-16"], 300),
    ...deposits(2, "Bonus", ["2027-02-27"], 400),
    ...deposits(3, "Pension", ["2026-12-31", "2027-01-31", "2027-02-28"], 500),
  ], "2027-03-05", "2027-03-31");
  assert.deepEqual(income.map(({ date, accountId, amount }) => [date, accountId, amount]), [
    ["2027-03-15", 1, 1050], ["2027-03-31", 1, 1050], ["2027-03-17", 2, 200], ["2027-03-31", 2, 200], ["2027-03-31", 3, 500],
  ]);
});

test("semimonthly 15th and 30th pay restores the 30th after short months", () => {
  for (const [year, februaryDate] of [[2027, 28], [2028, 29]]) {
    const deposits = ["01-15", "01-30", "02-15", `02-${februaryDate}`]
      .map(date => ({ accountId: 1, name: "Payroll", date: `${year}-${date}`, amount: 1000 }));
    const income = projectIncome(deposits, `${year}-03-02`, `${year}-04-30`);
    assert.deepEqual(income.map(event => event.date), ["03-15", "03-30", "04-15", "04-30"].map(date => `${year}-${date}`));
  }
});
