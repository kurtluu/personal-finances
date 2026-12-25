import { isCalendarYear } from "./transaction-ranges";

export class ApiError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function api(handler: () => unknown | Promise<unknown>) {
  const headers = { "Cache-Control": "no-store" };
  return Promise.resolve().then(handler).then(
    (value) => value instanceof Response ? value : Response.json(value, { headers }),
    (error: unknown) => {
      if (error instanceof ApiError) return Response.json({ error: error.message }, { status: error.status, headers });
      return Response.json({ error: "The operation could not be completed." }, { status: 500, headers });
    },
  );
}

export async function bodyOf(request: Request, optional = false): Promise<Record<string, unknown>> {
  sameSite(request);
  const text = await request.text();
  if (optional && !text.trim()) return {};
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    throw new ApiError("Use Content-Type: application/json.", 415);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new ApiError("Expected a JSON object."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiError("Expected a JSON object.");
  return parsed as Record<string, unknown>;
}

export function idOf(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ApiError("Invalid ID.");
  return Number(value);
}

export function monthOf(value: string) {
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value)) throw new ApiError("Month must be YYYY-MM.");
  return value;
}

export function requestedCalendarYear(year: string | null, month: string | null, range: string | null) {
  if (year === null) return null;
  if (month !== null || range !== null) throw new ApiError("Use only one of month, range, or year.");
  if (!isCalendarYear(year)) throw new ApiError("Year must be YYYY.");
  return year;
}

export function sameSite(request: Request) {
  if (request.headers.get("sec-fetch-site") === "cross-site") throw new ApiError("Cross-site requests are not allowed.", 403);
}

export type IdContext = { params: Promise<{ id: string }> };
