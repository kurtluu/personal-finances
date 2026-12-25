import { api, ApiError, idOf, sameSite, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { reclassify } from "@/lib/transactions";

export function DELETE(request: Request, context: IdContext) {
  return api(async () => {
    sameSite(request);
    const id = idOf((await context.params).id);
    const db = getDb();
    return db.transaction(() => {
      if (!db.prepare("DELETE FROM merchant_rules WHERE id=?").run(id).changes) throw new ApiError("Rule not found.", 404);
      reclassify(db);
      return { deleted: true };
    })();
  });
}
