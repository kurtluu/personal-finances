import { api, sameSite } from "@/lib/api";
import { getDb } from "@/lib/db";
import { exportFormat, exportReport } from "@/lib/export";

export function GET(request: Request) {
  return api(() => {
    sameSite(request);
    const params = new URL(request.url).searchParams;
    const file = exportFormat(params);
    return new Response(exportReport(getDb(), params, file), { headers: {
      "Content-Type": file.format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
      "Content-Disposition": "attachment; filename=\"" + file.type + "." + file.format + "\"",
      "Cache-Control": "no-store",
    } });
  });
}
