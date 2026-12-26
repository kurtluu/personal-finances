import { deleteAccount, updateAccount } from "@/lib/accounts";
import { api, ApiError, bodyOf, idOf, sameSite, type IdContext } from "@/lib/api";
import { linkAccountToCard } from "@/lib/cards";
import { getDb } from "@/lib/db";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const { id } = await context.params;
    const input = await bodyOf(request);
    if (Object.hasOwn(input, "card_id")) {
      if (Object.keys(input).length !== 1 || (input.card_id !== null && typeof input.card_id !== "string")) {
        throw new ApiError("Send only card_id as a string or null.");
      }
      return linkAccountToCard(getDb(), id, input.card_id);
    }
    return updateAccount(getDb(), idOf(id), input);
  });
}

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    return deleteAccount(getDb(), idOf((await context.params).id));
  });
}
