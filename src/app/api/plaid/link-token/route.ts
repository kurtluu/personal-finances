import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { createLinkToken, plaidItemId, plaidProduct } from "@/lib/plaid";

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request, true);
    const itemId = plaidItemId(body.itemId);
    return createLinkToken(getDb(), plaidProduct(itemId === undefined ? body.product : undefined), itemId);
  });
}
