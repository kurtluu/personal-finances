import { api, bodyOf, idOf, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { assignTransactionEvent } from "@/lib/events";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => assignTransactionEvent(getDb(), idOf((await context.params).id), await bodyOf(request)));
}
