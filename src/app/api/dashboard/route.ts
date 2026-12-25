import { api } from "@/lib/api";
import { dashboardReport } from "@/lib/dashboard-report";
import { getDb } from "@/lib/db";

export function GET(request: Request) {
  return api(() => dashboardReport(getDb(), new URL(request.url).searchParams));
}
