export const budgetModes = ["flex", "category"] as const;
export const budgetBuckets = ["fixed", "non_monthly", "flex"] as const;

export type BudgetMode = typeof budgetModes[number];
export type BudgetBucket = typeof budgetBuckets[number];

export type CategoryBudget = {
  category: string; bucket: BudgetBucket; monthly_target: number;
  rollover_enabled: boolean; rollover_starting_balance: number;
};

export type BudgetInput = {
  month: string;
  today: string;
  mode: BudgetMode;
  expectedIncome: number | null;
  flexTarget: number | null;
  rolloverStartMonth: string | null;
  categories: CategoryBudget[];
  spending: { month: string; category: string; amount: number }[];
  // One row per month that has any transaction.
  income: { month: string; amount: number }[];
};

const money = (value: number) => Math.round(value * 100) / 100;
const total = (values: number[]) => money(values.reduce((sum, value) => sum + value, 0));

export function shiftMonth(month: string, offset: number) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

function daysIn(month: string) {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
}

function incomeFor({ month, today, expectedIncome, income }: BudgetInput) {
  const actual = money(income.find(row => row.month === month)?.amount ?? 0);
  const complete = month < today.slice(0, 7);
  const history = income.filter(row => row.month >= shiftMonth(month, -3) && row.month < month);
  const average = history.length ? money(total(history.map(row => row.amount)) / history.length) : 0;
  // Before payday, plan on the income still to come instead of only what has posted.
  const fallback = expectedIncome ?? average;
  if (actual > 0 && (complete || actual >= fallback)) return { amount: actual, actual, basis: "actual" as const };
  if (expectedIncome !== null) return { amount: expectedIncome, actual, basis: "expected" as const };
  if (!complete && average > 0) return { amount: average, actual, basis: "average" as const };
  return { amount: 0, actual, basis: "none" as const };
}

export function computeBudget(input: BudgetInput) {
  const { month, today, mode, flexTarget, rolloverStartMonth, categories, spending } = input;
  const spentIn = (period: string, category: string) =>
    total(spending.filter(row => row.month === period && row.category === category).map(row => row.amount));

  const rolls = (budget: CategoryBudget) => budget.rollover_enabled && (mode === "category" || budget.bucket !== "flex")
    && (!rolloverStartMonth || month >= rolloverStartMonth);
  const carry = new Map(categories.map(budget => [budget.category, rolls(budget) ? budget.rollover_starting_balance : 0]));
  const committedCategories = categories.filter(budget => budget.bucket !== "flex");
  const flexCategories = categories.filter(budget => budget.bucket === "flex");
  for (let period = rolloverStartMonth ?? month; period < month; period = shiftMonth(period, 1)) {
    // Only the part of a target that income covered can roll over. Set-asides are funded before flex.
    const { amount, basis } = incomeFor({ ...input, month: period });
    const share = (available: number, targets: number) =>
      basis === "none" || targets <= 0 ? 1 : Math.min(1, Math.max(0, available / targets));
    const reserved = total(committedCategories.map(budget =>
      Math.max(budget.monthly_target, spentIn(period, budget.category) - carry.get(budget.category)!)));
    const committedShare = share(amount, total(committedCategories.map(budget => budget.monthly_target)));
    const flexShare = share(amount - reserved, total(flexCategories.map(budget => budget.monthly_target)));
    for (const budget of categories.filter(rolls)) {
      const funded = money(budget.monthly_target * (budget.bucket === "flex" ? flexShare : committedShare));
      carry.set(budget.category, carry.get(budget.category)! + funded - spentIn(period, budget.category));
    }
  }

  const lines = categories.map(budget => {
    const carried = money(carry.get(budget.category)!);
    const spent = spentIn(month, budget.category);
    return { ...budget, spent, carried, remaining: money(budget.monthly_target + carried - spent) };
  });

  const income = incomeFor(input);
  const committed = lines.filter(line => line.bucket !== "flex");
  // Unposted bills stay set aside; rolled-over money covers spending before this month's income does.
  const reserved = total(committed.map(line => Math.max(line.monthly_target, line.spent - line.carried)));
  const totalSpent = total(spending.filter(row => row.month === month).map(row => row.amount));
  const spent = money(totalSpent - total(committed.map(line => line.spent)));
  const flexLines = lines.filter(line => line.bucket === "flex");
  const categoryTargets = total(flexLines.map(line => line.monthly_target));
  const target = mode === "flex" ? flexTarget : categoryTargets > 0 ? categoryTargets : null;
  const carried = mode === "category" ? total(flexLines.map(line => line.carried)) : 0;
  const residual = income.basis === "none" ? null : money(income.amount - reserved);
  const limitedByIncome = target !== null && residual !== null && residual < target;
  const base = target === null ? residual : limitedByIncome ? residual : target;
  const available = base === null ? null : money(base + carried);
  const leftToSpend = available === null ? null : money(available - spent);

  const days = daysIn(month);
  const current = today.slice(0, 7) === month;
  const day = Number(today.slice(8, 10));
  const daysRemaining = current ? days - day + 1 : month > today.slice(0, 7) ? days : 0;
  const expectedSpent = current && available !== null ? money(Math.max(0, available) * day / days) : null;

  return {
    month, mode, current, income, lines, totalSpent, reserved, limitedByIncome,
    flex: { target, carried, available, spent },
    leftToSpend, daysRemaining,
    dailySafeToSpend: current && leftToSpend !== null ? Math.floor(Math.max(0, leftToSpend) / daysRemaining * 100) / 100 : null,
    pace: expectedSpent === null ? null : { day, days, expectedSpent, difference: money(spent - expectedSpent) },
  };
}

export type Budget = ReturnType<typeof computeBudget>;
