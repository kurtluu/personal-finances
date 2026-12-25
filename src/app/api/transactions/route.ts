import { api } from "@/lib/api";
import { getDb } from "@/lib/db";
import { transactionActivity } from "@/lib/transactions";

export function GET(request: Request) {
  return api(() => transactionActivity(getDb(), new URL(request.url).searchParams));
}
