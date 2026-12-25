import { deleteAccount, updateAccount } from "@/lib/accounts";
import { api, bodyOf, idOf, sameSite, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const id = idOf((await context.params).id);
    const input = await bodyOf(request);
    return updateAccount(getDb(), id, input);
  });
}

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    return deleteAccount(getDb(), idOf((await context.params).id));
  });
}
