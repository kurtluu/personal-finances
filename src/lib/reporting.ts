import { isLiability } from "./account-types";
import { ApiError, monthOf } from "./api";
import { categories } from "./categories";
import { accountName, dataScope, isDemo, type Db, visibleSpending } from "./db";
import { getRecurringSummary } from "./recurring";
import { transactionRange } from "./transaction-ranges";

type Totals = { month: string; spending: number; income: number };
type Account = {
  id: number; name: string; institution: string; type: string; subtype: string | null; balance: number | null;
  available_balance: number | null; credit_limit: number | null; mask: string | null; source: string; updated_at: string;
};

export function monthShift(month: string, offset: number) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

function monthsEnding(month: string, count: number) {
  return Array.from({ length: count }, (_, i) => monthShift(month, i + 1 - count));
}

function monthEnd(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}

export function currentMonth() { return new Date().toISOString().slice(0, 7); }

export function latestTransactionMonth(db: Db, scope: string) {
  return (db.prepare(`SELECT substr(MAX(date),1,7) AS month FROM transactions WHERE ${scope}`).get() as { month: string | null }).month;
}

const money = (value: number) => Math.round(value * 100) / 100;
const incomeCondition = "is_transfer = 0 AND is_cc_payment = 0 AND hidden_by_rule = 0 AND is_returned = 0 AND category = 'Income' AND amount < 0";

function queryTotals(db: Db, scope: string, from: string, until: string, spendingWhere = visibleSpending, incomeWhere = incomeCondition) {
  return db.prepare(`SELECT substr(date,1,7) AS month,
    ROUND(SUM(CASE WHEN ${spendingWhere} THEN amount ELSE 0 END),2) AS spending,
    ROUND(SUM(CASE WHEN ${incomeWhere} THEN -amount ELSE 0 END),2) AS income
    FROM transactions WHERE ${scope} AND date BETWEEN ? AND ? GROUP BY month`)
    .all(from, until) as Totals[];
}

function sumMonths<T extends { month: string }>(rows: T[], from: string, until: string, amount: (row: T) => number) {
  return rows.reduce((sum, row) => row.month >= from && row.month < until ? sum + amount(row) : sum, 0);
}

export function dashboard(db: Db, requestedMonth: string | null, requestedRange: string | null, year: string | null, includeHidden = false) {
  const range = requestedRange === null ? undefined : transactionRange(requestedRange);
  if (requestedRange !== null) {
    if (requestedMonth !== null) throw new ApiError("Use either month or range, not both.");
    if (!range) throw new ApiError("Invalid time range.");
  }
  const demo = isDemo(db);
  const scope = dataScope(demo);
  const spendingWhere = includeHidden ? "is_returned = 0 AND category <> 'Income'" : visibleSpending;
  const incomeWhere = includeHidden ? "is_returned = 0 AND category = 'Income' AND amount < 0" : incomeCondition;
  const availableMonths = (db.prepare(`SELECT DISTINCT substr(date,1,7) AS month
    FROM transactions WHERE ${scope} ORDER BY month DESC`).all() as { month: string }[]).map(row => row.month);
  const month = year ? `${year}-12` : requestedMonth === null ? availableMonths[0] ?? currentMonth() : monthOf(requestedMonth);
  const periodMonths = year ? 12 : range?.months ?? 1;
  const start = periodMonths ? monthShift(month, 1 - periodMonths) : availableMonths.at(-1) ?? month;
  const endDate = monthEnd(month);
  const comparisonStart = monthShift(start, -3 * periodMonths);
  const previousStart = monthShift(start, -periodMonths);
  const trendStart = range || year ? start : monthShift(month, -5);
  const totals = queryTotals(db, scope, trendStart < comparisonStart ? trendStart : comparisonStart, endDate, spendingWhere, incomeWhere);
  const totalsByMonth = new Map(totals.map(row => [row.month, row]));
  const monthly: Totals[] = [];
  for (let period = trendStart; ; period = monthShift(period, 1)) {
    monthly.push(totalsByMonth.get(period) ?? { month: period, spending: 0, income: 0 });
    if (period === month) break;
  }
  const spending = money(sumMonths(totals, start, endDate, row => row.spending));
  const income = money(sumMonths(totals, start, endDate, row => row.income));
  const previousPeriodSpending = money(sumMonths(totals, previousStart, start, row => row.spending));
  const priorPeriodsAverage = money(sumMonths(totals, comparisonStart, start, row => row.spending) / 3);
  const categoryRows = db.prepare(`SELECT category, substr(date,1,7) AS month, SUM(amount) AS amount
    FROM transactions WHERE ${scope} AND ${spendingWhere} AND date BETWEEN ? AND ?
    GROUP BY category, month`).all(comparisonStart, endDate) as { category: string; month: string; amount: number }[];
  const spendByCategory = categories.filter(category => category !== "Income" && (includeHidden || category !== "Transfer")).map(category => {
    const rows = categoryRows.filter(row => row.category === category);
    const previousPeriod = money(sumMonths(rows, previousStart, start, row => row.amount));
    const average = money(sumMonths(rows, comparisonStart, start, row => row.amount) / 3);
    return {
      category, current: money(sumMonths(rows, start, endDate, row => row.amount)),
      previousPeriod, priorPeriodsAverage: average,
      ...(!range && !year && { lastMonth: previousPeriod, threeMonthAverage: average }),
    };
  }).sort((a, b) => b.current - a.current);

  const period = `date BETWEEN ? AND ? AND ${scope}`;
  const args = [`${start}-01`, endDate];
  const dailyAmounts = db.prepare(`SELECT date, ROUND(SUM(amount),2) AS spending FROM transactions
    WHERE ${period} AND ${spendingWhere} GROUP BY date`).all(...args) as { date: string; spending: number }[];
  const dailyByDate = new Map(dailyAmounts.map(row => [row.date, row]));
  const daily: typeof dailyAmounts = [];
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let day = Date.parse(`${start}-01T00:00:00Z`); day <= end; day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    daily.push(dailyByDate.get(date) ?? { date, spending: 0 });
  }
  const topMerchants = db.prepare(`SELECT merchant_name AS merchant, ROUND(SUM(amount),2) AS amount, COUNT(*) AS count
    FROM transactions WHERE ${period} AND ${spendingWhere} GROUP BY merchant_name COLLATE NOCASE
    HAVING SUM(amount) > 0 ORDER BY amount DESC LIMIT 10`).all(...args);
  const recurringSubscriptions = db.prepare(`SELECT merchant_name AS merchant, category, ROUND(SUM(amount),2) AS amount,
    MAX(date) AS date FROM transactions WHERE ${period} AND ${spendingWhere}
    AND (is_recurring = 1 OR category = 'Subscriptions') AND amount > 0
    GROUP BY merchant_name COLLATE NOCASE, category ORDER BY amount DESC`).all(...args);
  const hidden = db.prepare(`SELECT
    COUNT(CASE WHEN is_transfer=1 OR is_cc_payment=1 OR hidden_by_rule=1 OR is_returned=1 THEN 1 END) AS count,
    ROUND(COALESCE(SUM(CASE WHEN amount > 0 AND is_transfer=1 AND is_returned=0 THEN amount END),0),2) AS transfers,
    ROUND(COALESCE(SUM(CASE WHEN amount > 0 AND is_cc_payment=1 AND is_returned=0 THEN amount END),0),2) AS creditCardPayments
    FROM transactions WHERE ${period}`).get(...args);
  return {
    demo, month, availableMonths, range: range?.value ?? null, year, includeHidden,
    kpis: { spending, previousPeriodSpending, priorPeriodsAverage, income, cashFlow: money(income - spending),
      ...(!range && !year && { lastMonthSpending: previousPeriodSpending, threeMonthAverage: priorPeriodsAverage }) },
    spendByCategory, spendOverTime: { monthly, daily }, topMerchants, recurringSubscriptions, hidden,
    recurringSummary: getRecurringSummary(db, demo),
  };
}

export function balances(db: Db, scope: string) {
  const accounts = db.prepare(`SELECT id, ${accountName("accounts")} AS name, institution, type, subtype, balance, available_balance,
    credit_limit, mask, source, updated_at FROM accounts WHERE ${scope} ORDER BY type, name`).all() as Account[];
  const assets = accounts.filter(a => !isLiability(a.type));
  const liabilities = accounts.filter(a => isLiability(a.type));
  const assetsTotal = money(assets.reduce((sum, a) => sum + (a.balance ?? 0), 0));
  const liabilitiesTotal = money(liabilities.reduce((sum, a) => sum + (a.balance ?? 0), 0));
  return { assets, liabilities, assetsTotal, liabilitiesTotal, netWorth: money(assetsTotal - liabilitiesTotal) };
}

export function netWorth(db: Db) {
  const demo = isDemo(db);
  const scope = dataScope(demo);
  const history = db.prepare(`SELECT month, assets, liabilities, net_worth FROM net_worth_snapshots
    WHERE ${scope} ORDER BY month`).all() as { month: string; assets: number; liabilities: number; net_worth: number }[];
  const month = latestTransactionMonth(db, scope) ?? history.at(-1)?.month ?? currentMonth();
  const timeline = monthsEnding(month, 6);
  const totals = queryTotals(db, scope, timeline[0], monthEnd(month));
  const cashFlow = timeline.map(period => {
    const row = totals.find(item => item.month === period) ?? { month: period, income: 0, spending: 0 };
    return { ...row, net: money(row.income - row.spending) };
  });
  return { demo, history, ...balances(db, scope), cashFlow };
}

export function saveRealSnapshot(db: Db) {
  const { assetsTotal, liabilitiesTotal, netWorth } = balances(db, dataScope(false));
  db.prepare(`INSERT INTO net_worth_snapshots (month, assets, liabilities, net_worth, source) VALUES (?, ?, ?, ?, 'real')
    ON CONFLICT(month, source) DO UPDATE SET assets=excluded.assets, liabilities=excluded.liabilities, net_worth=excluded.net_worth`)
    .run(currentMonth(), assetsTotal, liabilitiesTotal, netWorth);
}
