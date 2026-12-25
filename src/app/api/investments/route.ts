import { api } from "@/lib/api";
import { getDb } from "@/lib/db";
import { investments } from "@/lib/investments";

export function GET(request: Request) {
  return api(() => investments(getDb(), new URL(request.url).searchParams.get("accountId")));
}
