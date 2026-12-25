import { ApiError, monthOf } from "./api";
import { budgetBuckets, budgetModes, computeBudget, shiftMonth, type BudgetBucket, type BudgetMode, type CategoryBudget } from "./budget-math";
import { categories } from "./categories";
import { dataScope, isDemo, type Db, visibleSpending } from "./db";
import { currentMonth, latestTransactionMonth } from "./reporting";

const budgetCategories = categories.filter(category => category !== "Income" && category !== "Transfer");

type Settings = {
  mode: BudgetMode; expected_income: number | null; flex_target: number | null; rollover_start_month: string | null;
};

function budgetSource(demo: boolean) {
  return demo ? "demo" : "real";
}

// Demo data is historical, so it defaults to its latest month rather than today's.
function defaultMonth(db: Db, demo: boolean) {
  return (demo ? latestTransactionMonth(db, dataScope(demo)) : null) ?? currentMonth();
}

function loadConfig(db: Db, source: string) {
  const settings = (db.prepare(`SELECT mode, expected_income, flex_target, rollover_start_month
    FROM budget_settings WHERE source=?`).get(source) as Settings | undefined)
    ?? { mode: "flex", expected_income: null, flex_target: null, rollover_start_month: null };
  const saved = db.prepare(`SELECT category, bucket, monthly_target, rollover_enabled, rollover_starting_balance
    FROM category_budgets WHERE source=?`).all(source) as CategoryBudget[];
  const byCategory = new Map(saved.map(row => [row.category, row]));
  const lines: CategoryBudget[] = budgetCategories.map(category => {
    const row = byCategory.get(category);
    return row ? { ...row, rollover_enabled: Boolean(row.rollover_enabled) }
      : { category, bucket: "flex", monthly_target: 0, rollover_enabled: false, rollover_starting_balance: 0 };
  });
  return { settings, categories: lines };
}

export function budget(db: Db, requestedMonth: string | null) {
  const demo = isDemo(db);
  const scope = dataScope(demo);
  const month = requestedMonth === null ? defaultMonth(db, demo) : monthOf(requestedMonth);
  const config = loadConfig(db, budgetSource(demo));
  const { settings } = config;
  const historyStart = shiftMonth(month, -3);
  const start = settings.rollover_start_month && settings.rollover_start_month < historyStart
    ? settings.rollover_start_month : historyStart;
  const range = [`${start}-01`, `${month}-31`];
  const spending = db.prepare(`SELECT substr(date,1,7) AS month, category, ROUND(SUM(amount),2) AS amount
    FROM transactions WHERE ${scope} AND ${visibleSpending} AND date BETWEEN ? AND ? GROUP BY month, category`)
    .all(...range) as { month: string; category: string; amount: number }[];
  const income = db.prepare(`SELECT substr(date,1,7) AS month,
    ROUND(SUM(CASE WHEN category='Income' AND amount < 0 AND is_transfer=0 AND is_cc_payment=0 AND hidden_by_rule=0 AND is_returned=0
      THEN -amount ELSE 0 END),2) AS amount
    FROM transactions WHERE ${scope} AND date BETWEEN ? AND ? GROUP BY month`)
    .all(...range) as { month: string; amount: number }[];
  const months = new Set((db.prepare(`SELECT DISTINCT substr(date,1,7) AS month FROM transactions WHERE ${scope}`)
    .all() as { month: string }[]).map(row => row.month));
  months.add(month).add(defaultMonth(db, demo));
  return {
    demo, settings, months: [...months].sort().reverse(),
    ...computeBudget({
      month, today: new Date().toISOString().slice(0, 10), mode: settings.mode,
      expectedIncome: settings.expected_income, flexTarget: settings.flex_target,
      rolloverStartMonth: settings.rollover_start_month, categories: config.categories, spending, income,
    }),
  };
}

function amountOf(value: unknown, field: string, allowNegative = false) {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e9 || (!allowNegative && value < 0)) {
    throw new ApiError(`${field} must be ${allowNegative ? "a number" : "a non-negative number"}.`);
  }
  return Math.round(value * 100) / 100;
}

function categoryBudgetOf(value: unknown): CategoryBudget {
  if (!value || typeof value !== "object") throw new ApiError("Each category budget must be an object.");
  const row = value as Record<string, unknown>;
  const category = budgetCategories.find(item => item === row.category);
  if (!category) throw new ApiError("Select a valid spending category.");
  if (!budgetBuckets.includes(row.bucket as BudgetBucket)) throw new ApiError("Bucket must be fixed, non_monthly, or flex.");
  if (typeof row.rollover_enabled !== "boolean") throw new ApiError("rollover_enabled must be true or false.");
  return {
    category, bucket: row.bucket as BudgetBucket, rollover_enabled: row.rollover_enabled,
    monthly_target: amountOf(row.monthly_target, "monthly_target"),
    rollover_starting_balance: amountOf(row.rollover_starting_balance ?? 0, "rollover_starting_balance", true),
  };
}

// Omitted fields keep their saved values; null clears an optional amount or month.
export function saveBudget(db: Db, body: Record<string, unknown>) {
  const demo = isDemo(db);
  const source = budgetSource(demo);
  if (body.demo !== undefined && body.demo !== demo) {
    throw new ApiError("Your data changed between demo and real. Review the reloaded budget and save again.", 409);
  }
  const month = body.month === undefined ? null : monthOf(String(body.month));
  db.transaction(() => {
    const saved = loadConfig(db, source).settings;
    const next = { ...saved };
    if (body.mode !== undefined) {
      if (!budgetModes.includes(body.mode as BudgetMode)) throw new ApiError("Mode must be flex or category.");
      next.mode = body.mode as BudgetMode;
    }
    for (const field of ["expected_income", "flex_target"] as const) {
      if (body[field] !== undefined) next[field] = body[field] === null ? null : amountOf(body[field], field);
    }
    if (body.rollover_start_month !== undefined) {
      next.rollover_start_month = body.rollover_start_month === null ? null : monthOf(String(body.rollover_start_month));
    }
    if (body.categories !== undefined) {
      if (!Array.isArray(body.categories)) throw new ApiError("categories must be a list.");
      const upsert = db.prepare(`INSERT INTO category_budgets
        (source, category, bucket, monthly_target, rollover_enabled, rollover_starting_balance) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, category) DO UPDATE SET bucket=excluded.bucket, monthly_target=excluded.monthly_target,
        rollover_enabled=excluded.rollover_enabled, rollover_starting_balance=excluded.rollover_starting_balance`);
      for (const row of body.categories.map(categoryBudgetOf)) {
        upsert.run(source, row.category, row.bucket, row.monthly_target, Number(row.rollover_enabled), row.rollover_starting_balance);
      }
    }
    if (!next.rollover_start_month && db.prepare("SELECT 1 FROM category_budgets WHERE source=? AND rollover_enabled=1").get(source)) {
      // Moving the start would drop balances already carried, so it can't be cleared while in use.
      if (saved.rollover_start_month) throw new ApiError("Turn off rollover before clearing Rollover starts.");
      next.rollover_start_month = month ?? defaultMonth(db, demo);
    }
    db.prepare(`INSERT INTO budget_settings (source, mode, expected_income, flex_target, rollover_start_month)
      VALUES (@source, @mode, @expected_income, @flex_target, @rollover_start_month)
      ON CONFLICT(source) DO UPDATE SET mode=excluded.mode, expected_income=excluded.expected_income,
      flex_target=excluded.flex_target, rollover_start_month=excluded.rollover_start_month`).run({ source, ...next });
  })();
  return budget(db, month);
}
