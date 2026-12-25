import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/budget-math.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } });
const { computeBudget } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

const line = (category, bucket, monthly_target, rollover_enabled = false, rollover_starting_balance = 0) =>
  ({ category, bucket, monthly_target, rollover_enabled, rollover_starting_balance });
const spend = (month, category, amount) => ({ month, category, amount });
const budget = overrides => computeBudget({
  month: "2026-04", today: "2026-04-10", mode: "flex", expectedIncome: 5000, flexTarget: 1500,
  rolloverStartMonth: null, categories: [], spending: [], income: [], ...overrides,
});

test("rollover accumulates from the start month through the previous month only", () => {
  const categories = [line("Travel", "non_monthly", 100, true, 50)];
  const spending = [spend("2025-12", "Travel", 9999), spend("2026-02", "Travel", 30), spend("2026-03", "Travel", 250), spend("2026-04", "Travel", 40)];
  const result = budget({ rolloverStartMonth: "2026-02", categories, spending });
  assert.equal(result.lines[0].carried, -30);
  assert.equal(result.lines[0].remaining, 30);
  assert.equal(budget({ month: "2026-02", rolloverStartMonth: "2026-02", categories, spending }).lines[0].carried, 50);
  assert.equal(budget({ month: "2026-01", rolloverStartMonth: "2026-02", categories, spending }).lines[0].carried, 0);
  assert.equal(budget({ rolloverStartMonth: "2026-02", categories: [line("Travel", "non_monthly", 100)], spending }).lines[0].carried, 0);
});

test("rolled-over money covers a non-monthly expense before this month's income", () => {
  const result = budget({
    rolloverStartMonth: "2026-01", categories: [line("Travel", "non_monthly", 100, true)],
    spending: [spend("2026-04", "Travel", 350)],
  });
  assert.equal(result.lines[0].carried, 300);
  assert.equal(result.reserved, 100);
});

test("category targets include flex rollover; flex mode shares one target", () => {
  const input = {
    rolloverStartMonth: "2026-03", categories: [line("Dining", "flex", 200, true)],
    spending: [spend("2026-03", "Dining", 150), spend("2026-04", "Dining", 60), spend("2026-04", "Gas", 10)],
  };
  assert.deepEqual(budget({ ...input, mode: "category" }).flex, { target: 200, carried: 50, available: 250, spent: 70 });
  assert.equal(budget({ ...input, mode: "category" }).leftToSpend, 180);
  assert.equal(budget(input).leftToSpend, 1430);
});

test("refunds can make net spend negative without shrinking a fixed reserve", () => {
  const result = budget({
    categories: [line("Utilities", "fixed", 100), line("Shopping", "flex", 0)],
    spending: [spend("2026-04", "Utilities", -20), spend("2026-04", "Shopping", -75)],
  });
  assert.equal(result.reserved, 100);
  assert.equal(result.flex.spent, -75);
  assert.equal(result.leftToSpend, 1575);
});

test("unposted fixed bills stay reserved and overspent bills reserve what was spent", () => {
  const categories = [line("Utilities", "fixed", 2000), line("Health", "fixed", 100)];
  const result = budget({ flexTarget: null, categories, spending: [spend("2026-04", "Health", 250)] });
  assert.equal(result.reserved, 2250);
  assert.equal(result.leftToSpend, 2750);
  const capped = budget({ flexTarget: 4000, categories });
  assert.equal(capped.limitedByIncome, true);
  assert.equal(capped.leftToSpend, 2900);
});

test("income falls back to expected or trailing average until the paycheck posts", () => {
  const income = [{ month: "2026-02", amount: 3000 }, { month: "2026-03", amount: 5000 }, { month: "2026-04", amount: 100 }];
  assert.deepEqual(budget({ income }).income, { amount: 5000, actual: 100, basis: "expected" });
  assert.deepEqual(budget({ income, expectedIncome: null }).income, { amount: 4000, actual: 100, basis: "average" });
  assert.equal(budget({ income, month: "2026-03" }).income.amount, 5000);
  assert.equal(budget({ income: [{ month: "2026-04", amount: 6000 }] }).income.basis, "actual");
  const unknown = budget({ expectedIncome: null, flexTarget: null });
  assert.equal(unknown.income.basis, "none");
  assert.equal(unknown.leftToSpend, null);
  assert.equal(unknown.dailySafeToSpend, null);
});

test("pace and daily safe-to-spend apply to the current month only", () => {
  const spending = [spend("2026-04", "Dining", 600)];
  const result = budget({ spending });
  assert.equal(result.daysRemaining, 21);
  assert.equal(result.dailySafeToSpend, 42.85);
  assert.deepEqual(result.pace, { day: 10, days: 30, expectedSpent: 500, difference: 100 });
  assert.equal(budget({ spending, today: "2026-04-30" }).dailySafeToSpend, 900);
  assert.equal(budget({ spending: [spend("2026-04", "Dining", 2000)] }).dailySafeToSpend, 0);
  const past = budget({ spending, today: "2026-05-01" });
  assert.equal(past.pace, null);
  assert.equal(past.dailySafeToSpend, null);
});

test("only the part of a target that income covered rolls over", () => {
  const categories = [
    line("Utilities", "fixed", 800), line("Travel", "non_monthly", 200, true), line("Dining", "flex", 300, true),
  ];
  const carried = amount => budget({
    mode: "category", categories, rolloverStartMonth: "2026-03", income: [{ month: "2026-03", amount }],
  }).lines.map(row => row.carried);
  assert.deepEqual(carried(5000), [0, 200, 300]);
  assert.deepEqual(carried(1150), [0, 200, 150]);
  assert.deepEqual(carried(1000), [0, 200, 0]);
  assert.deepEqual(carried(500), [0, 100, 0]);
  const overspent = budget({
    mode: "category", categories, rolloverStartMonth: "2026-03", income: [{ month: "2026-03", amount: 1000 }],
    spending: [spend("2026-03", "Dining", 40)],
  });
  assert.equal(overspent.lines[2].carried, -40);
});
