import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { createGoal, listGoals } from "@/lib/goals";

export function GET() {
  return api(() => listGoals(getDb()));
}

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    return createGoal(getDb(), body);
  });
}
