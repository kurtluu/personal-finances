import { api, bodyOf } from "@/lib/api";
import { budget, saveBudget } from "@/lib/budgets";
import { getDb } from "@/lib/db";

export function GET(request: Request) {
  const month = new URL(request.url).searchParams.get("month");
  return api(() => budget(getDb(), month));
}

export function PUT(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    return saveBudget(getDb(), body);
  });
}
