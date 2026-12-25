import { api } from "@/lib/api";
import { getDb } from "@/lib/db";
import { netWorth } from "@/lib/reporting";

export function GET() {
  return api(() => netWorth(getDb()));
}
