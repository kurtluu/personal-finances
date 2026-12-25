import { api, bodyOf } from "@/lib/api";
import { getCashFlow, saveStatement } from "@/lib/cash-flow";
import { getDb } from "@/lib/db";

export function GET() {
  return api(() => getCashFlow(getDb()));
}

export function PUT(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    saveStatement(getDb(), body);
    return { ok: true };
  });
}
