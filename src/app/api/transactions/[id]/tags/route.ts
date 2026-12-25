import { api, bodyOf, idOf, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { updateTransactionTags } from "@/lib/transaction-review";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const id = idOf((await context.params).id);
    const body = await bodyOf(request);
    return updateTransactionTags(getDb(), id, body);
  });
}
