import { api, bodyOf, idOf, sameSite } from "@/lib/api";
import { addCard, cardsReport, deleteCard, updateCard } from "@/lib/cards";
import { getDb } from "@/lib/db";

export function GET() {
  return api(() => cardsReport(getDb()));
}

export function POST(request: Request) {
  return api(async () => {
    const body = await bodyOf(request);
    return Response.json(addCard(getDb(), body), { status: 201, headers: { "Cache-Control": "no-store" } });
  });
}

export function PATCH(request: Request) {
  return api(async () => {
    const { id, ...fields } = await bodyOf(request);
    const cardId = idOf(typeof id === "number" || typeof id === "string" ? String(id) : "");
    return updateCard(getDb(), cardId, fields);
  });
}

export function DELETE(request: Request) {
  return api(async () => {
    sameSite(request);
    const queryId = new URL(request.url).searchParams.get("id");
    const id = queryId ?? (await bodyOf(request, true)).id;
    return deleteCard(getDb(), idOf(typeof id === "number" || typeof id === "string" ? String(id) : ""));
  });
}
