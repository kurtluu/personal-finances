import { api, bodyOf, idOf, sameSite, type IdContext } from "@/lib/api";
import { deleteCard, updateCard } from "@/lib/cards";
import { getDb } from "@/lib/db";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const id = idOf((await context.params).id);
    const fields = await bodyOf(request);
    return updateCard(getDb(), id, fields);
  });
}

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    return deleteCard(getDb(), idOf((await context.params).id));
  });
}
