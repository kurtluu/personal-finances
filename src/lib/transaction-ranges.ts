export const transactionRanges = [
  { value: "all", label: "All Time", months: 0 },
  { value: "year", label: "Yearly (Last 12 months)", months: 12 },
  { value: "half-year", label: "Half Year (Last 6 months)", months: 6 },
  { value: "quarter", label: "Quarterly (Last 3 months)", months: 3 },
] as const;

export type TransactionRange = (typeof transactionRanges)[number]["value"];
export type TimePeriod = { month: string } | { range: TransactionRange } | { year: string };
export type ExtendedPeriod = Exclude<TimePeriod, { month: string }>;

export function transactionRange(value: string) {
  return transactionRanges.find(range => range.value === value);
}

export function isCalendarYear(value: string) {
  return /^[1-9]\d{3}$/.test(value);
}

export function timePeriod(value: string): TimePeriod {
  const range = transactionRange(value);
  if (range) return { range: range.value };
  return isCalendarYear(value) ? { year: value } : { month: value };
}

export function periodQuery(period: TimePeriod): Record<string, string> {
  if ("range" in period) return { range: period.range };
  if ("year" in period) return { year: period.year };
  return period.month ? { month: period.month } : {};
}
