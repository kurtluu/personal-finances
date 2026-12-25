import { updateAlertStatus } from "@/lib/alerts";
import { api, bodyOf, idOf, type IdContext } from "@/lib/api";
import { getDb } from "@/lib/db";

export function PATCH(request: Request, { params }: IdContext) {
  return api(async () => {
    const body = await bodyOf(request);
    return updateAlertStatus(getDb(), idOf((await params).id), body.status);
  });
}
