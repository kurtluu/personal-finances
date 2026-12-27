import { createAccount, listImportAccounts, listManualAccounts } from "@/lib/accounts";
import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";

export function GET(request: Request) {
  return api(() => new URL(request.url).searchParams.get("for") === "import" ? listImportAccounts(getDb()) : listManualAccounts(getDb()));
}

export function POST(request: Request) {
  return api(async () => {
    const input = await bodyOf(request);
    return createAccount(getDb(), input);
  });
}
