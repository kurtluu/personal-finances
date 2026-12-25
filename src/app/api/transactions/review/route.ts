import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { markReviewed } from "@/lib/transaction-review";

export function PATCH(request: Request) {
  return api(async () => {
    const { ids } = await bodyOf(request);
    return markReviewed(getDb(), ids);
  });
}
