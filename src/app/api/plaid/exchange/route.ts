import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { exchangeToken, finishReconnect, plaidItemId, plaidProduct } from "@/lib/plaid";

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request, true);
    const itemId = plaidItemId(body.itemId);
    if (itemId !== undefined) return finishReconnect(getDb(), itemId);
    return exchangeToken(getDb(), body.public_token ?? body.publicToken, body.institution_name ?? body.institutionName, plaidProduct(body.product));
  });
}
