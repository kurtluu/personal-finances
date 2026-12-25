import { api, bodyOf, idOf, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";
import { changeEventTransactions, eventCandidates } from "@/lib/events";

export function GET(request: Request, context: IdContext) {
  return api(async () => eventCandidates(getDb(), idOf((await context.params).id), new URL(request.url).searchParams));
}

export function PATCH(request: Request, context: IdContext) {
  return api(async () => changeEventTransactions(getDb(), idOf((await context.params).id), await bodyOf(request)));
}
