import { api, bodyOf } from "@/lib/api";
import { deleteRuleOverride, saveRuleOverride } from "@/lib/cards";
import { getDb } from "@/lib/db";

export function PATCH(request: Request) {
  return api(async () => ({ ruleOverride: saveRuleOverride(getDb(), await bodyOf(request)) }));
}

export function DELETE(request: Request) {
  return api(async () => ({ deleted: deleteRuleOverride(getDb(), await bodyOf(request)) }));
}
