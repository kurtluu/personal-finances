import { api, ApiError, bodyOf, idOf, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { detectRecurringSchedules } from "@/lib/recurring";
import { flag, reclassify, ruleCategory, saveRule } from "@/lib/transactions";

export function PATCH(request: Request, context: IdContext) {
  return api(async () => {
    const id = idOf((await context.params).id);
    const body = await bodyOf(request);
    const db = getDb();
    return db.transaction(() => {
      const existing = db.prepare("SELECT * FROM transactions WHERE id=?").get(id) as {
        merchant_name: string; category: string; category_override: string | null;
        transfer_override: number | null; cc_payment_override: number | null; returned_override: number | null;
      } | undefined;
      if (!existing) throw new ApiError("Transaction not found.", 404);
      if (body.createRule !== undefined && typeof body.createRule !== "boolean") throw new ApiError("createRule must be true or false.");
      const category = body.category === undefined ? existing.category_override : body.category === null ? null : ruleCategory(body.category);
      const transfer = body.is_transfer === undefined ? existing.transfer_override : body.is_transfer === null ? null : flag(body.is_transfer, "is_transfer");
      const payment = body.is_cc_payment === undefined ? existing.cc_payment_override : body.is_cc_payment === null ? null : flag(body.is_cc_payment, "is_cc_payment");
      if (body.is_returned !== undefined && body.is_returned !== null && typeof body.is_returned !== "boolean") {
        throw new ApiError("is_returned must be true, false, or null.");
      }
      const returned = body.is_returned === undefined ? existing.returned_override : body.is_returned === null ? null : Number(body.is_returned);
      db.prepare("UPDATE transactions SET category_override=?, transfer_override=?, cc_payment_override=?, returned_override=? WHERE id=?")
        .run(category, transfer, payment, returned, id);
      if (body.createRule) {
        const nextCategory = category ?? existing.category;
        const existingRule = db.prepare("SELECT hide_from_spending FROM merchant_rules WHERE pattern=?")
          .get(existing.merchant_name.trim()) as { hide_from_spending: number } | undefined;
        const hide = body.hideFromSpending === undefined ? existingRule?.hide_from_spending ?? 0 : flag(body.hideFromSpending, "hideFromSpending");
        saveRule(db, existing.merchant_name, nextCategory, nextCategory === "Transfer" || Boolean(hide));
      }
      const returnsChanged = body.createRule ? reclassify(db) : reclassify(db, "id=?", [id]);
      if (returnsChanged) detectRecurringSchedules(db);
      return { transaction: db.prepare("SELECT * FROM transactions WHERE id=?").get(id) };
    })();
  });
}
