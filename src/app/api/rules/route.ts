import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { listRules, reclassify, saveRule } from "@/lib/transactions";

export function GET() {
  return api(() => ({ rules: listRules(getDb()) }));
}

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    const db = getDb();
    return db.transaction(() => {
      const rule = saveRule(db, body.pattern, body.category, body.hide_from_spending);
      reclassify(db);
      return { rule };
    })();
  });
}
