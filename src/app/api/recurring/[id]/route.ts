import { api, bodyOf, idOf, sameSite, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { deleteRecurringSchedule, updateRecurringSchedule } from "@/lib/recurring";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const body = await bodyOf(request);
    const id = idOf((await context.params).id);
    return { schedule: updateRecurringSchedule(getDb(), id, body) };
  });
}

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    const id = idOf((await context.params).id);
    return deleteRecurringSchedule(getDb(), id);
  });
}
