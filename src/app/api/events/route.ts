import { api, bodyOf } from "@/lib/api";
import { getDb } from "@/lib/db";
import { createEvent, listEvents } from "@/lib/events";

export function GET() {
  return api(() => listEvents(getDb()));
}

export function POST(request: Request) {
  return api(async () => createEvent(getDb(), await bodyOf(request)));
}
