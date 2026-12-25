import { createAccount, listManualAccounts } from "@/lib/accounts";
import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";

export function GET() {
  return api(() => listManualAccounts(getDb()));
}

export function POST(request: Request) {
  return api(async () => {
    const input = await bodyOf(request);
    return createAccount(getDb(), input);
  });
}
