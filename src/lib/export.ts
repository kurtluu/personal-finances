import { ApiError } from "./api";
import { dashboardReport } from "./dashboard-report";
import type { Db } from "./db";
import { netWorth } from "./reporting";
import { transactionActivity } from "./transactions";

type Cell = string | number | null;

function csvCell(value: Cell) {
  if (value === null) return "";
  const text = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? "'" + value : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function csv(rows: Cell[][]) {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  return rows.map(row => Array.from({ length: width }, (_, index) => csvCell(row[index] ?? null)).join(",")).join("\r\n") + "\r\n";
}

function transactionsCsv({ transactions }: ReturnType<typeof transactionActivity>) {
  return csv([
    ["Date", "Merchant", "Description", "Category", "Account", "Amount", "Type", "Transfer", "Credit Card Payment",
      "Recurring", "Hidden by Rule", "Tags", "Notes"],
    ...transactions.map(row => [
      row.date, row.merchant_name, row.description, row.category, row.account_name, row.amount,
      row.is_cc_payment ? "Credit Card Payment" : row.is_transfer ? "Transfer"
        : row.amount < 0 ? "Inflow" : row.amount > 0 ? "Outflow" : "Zero",
      row.is_transfer, row.is_cc_payment, row.is_recurring, row.hidden_by_rule, row.tags.map(tag => tag.name).join("; "), row.notes,
    ]),
  ]);
}

function dashboardCsv(data: ReturnType<typeof dashboardReport>) {
  const { spending, income, cashFlow, previousPeriodSpending, priorPeriodsAverage } = data.kpis;
  return csv([
    ["Summary KPIs"], ["Metric", "Value"],
    ["Period", data.year ?? data.range ?? data.month],
    ["Spending", spending], ["Income", income], ["Cash Flow", cashFlow],
    ["Previous Period Spending", previousPeriodSpending], ["Prior Periods Average", priorPeriodsAverage],
    [], ["Spend by Category"], ["Category", "Current", "Previous Period", "Prior Periods Average"],
    ...data.spendByCategory.map(row => [row.category, row.current, row.previousPeriod, row.priorPeriodsAverage]),
    [], ["Monthly Trend"], ["Month", "Spending", "Income"],
    ...data.spendOverTime.monthly.map(row => [row.month, row.spending, row.income]),
  ]);
}

function netWorthCsv(data: ReturnType<typeof netWorth>) {
  const { assets, liabilities, netWorth, assetsTotal, liabilitiesTotal } = data;
  return csv([
    ["Summary"], ["Metric", "Value"], ["Net Worth", netWorth], ["Total Assets", assetsTotal], ["Total Liabilities", liabilitiesTotal],
    [], ["Accounts"], ["Group", "Name", "Institution", "Type", "Balance", "Source"],
    ...assets.map(row => ["Asset", row.name, row.institution, row.type, row.balance, row.source]),
    ...liabilities.map(row => ["Liability", row.name, row.institution, row.type, row.balance, row.source]),
    [], ["Monthly History"], ["Month", "Assets", "Liabilities", "Net Worth"],
    ...data.history.map(row => [row.month, row.assets, row.liabilities, row.net_worth]),
  ]);
}

export function exportFormat(params: URLSearchParams) {
  const type = params.get("type");
  const format = params.get("format");
  if (type !== "transactions" && type !== "dashboard" && type !== "net-worth") throw new ApiError("Invalid export type.");
  if (format !== "csv" && format !== "json") throw new ApiError("Invalid export format.");
  return { type, format } as const;
}

export function exportReport(db: Db, params: URLSearchParams, { type, format }: ReturnType<typeof exportFormat>) {
  if (type === "transactions") {
    const data = transactionActivity(db, params);
    return format === "json" ? JSON.stringify(data.transactions, null, 2) : transactionsCsv(data);
  }
  if (type === "dashboard") {
    const data = dashboardReport(db, params);
    return format === "json" ? JSON.stringify(data, null, 2) : dashboardCsv(data);
  }
  const data = netWorth(db);
  return format === "json" ? JSON.stringify(data, null, 2) : netWorthCsv(data);
}
