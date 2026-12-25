import { api, bodyOf, idOf, sameSite, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { deleteGoal, updateGoal } from "@/lib/goals";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const id = idOf((await context.params).id);
    const body = await bodyOf(request);
    return updateGoal(getDb(), id, body);
  });
}

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    return deleteGoal(getDb(), idOf((await context.params).id));
  });
}
