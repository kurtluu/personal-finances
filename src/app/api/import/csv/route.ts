import { api, ApiError, bodyOf } from "@/lib/api";
import { csvSource, importCsv } from "@/lib/csv";
import { getDb } from "@/lib/db";

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    if (typeof body.csvText !== "string") throw new ApiError("Expected CSV text.");
    return importCsv(getDb(), csvSource(body.source), body.csvText, body);
  });
}
