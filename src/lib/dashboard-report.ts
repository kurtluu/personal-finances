import { requestedCalendarYear } from "./api";
import { budget } from "./budgets";
import type { Db } from "./db";
import { dashboard } from "./reporting";

export function dashboardReport(db: Db, params: URLSearchParams) {
  const month = params.get("month");
  const range = params.get("range");
  const includeHidden = ["true", "1"].includes(params.get("includeHidden") ?? "");
  const data = dashboard(db, month, range, requestedCalendarYear(params.get("year"), month, range), includeHidden);
  // The latest and multi-month views show the default budget: latest for demo data, current otherwise.
  const pinned = data.range || data.year || data.month === data.availableMonths[0];
  return { ...data, budget: budget(db, pinned ? null : data.month) };
}
