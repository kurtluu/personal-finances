import { api, ApiError, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { createRecurringSchedule, detectRecurringSchedules, getRecurringData } from "@/lib/recurring";

export function GET(request: Request) {
  return api(() => getRecurringData(getDb(), new URL(request.url).searchParams.get("month")));
}

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    if (body.action === "detect") return detectRecurringSchedules(getDb());
    if (body.action !== undefined) throw new ApiError("Unknown recurring action.");
    return { schedule: createRecurringSchedule(getDb(), body) };
  });
}
