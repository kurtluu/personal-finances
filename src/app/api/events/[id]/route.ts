import { api, bodyOf, idOf, sameSite, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { deleteEvent, eventDetail, updateEvent } from "@/lib/events";

export function GET(_request: Request, context: IdContext) {
  return api(async () => eventDetail(getDb(), idOf((await context.params).id)));
}

export function PATCH(request: Request, context: IdContext) {
  return api(async () => updateEvent(getDb(), idOf((await context.params).id), await bodyOf(request)));
}

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    return deleteEvent(getDb(), idOf((await context.params).id));
  });
}
