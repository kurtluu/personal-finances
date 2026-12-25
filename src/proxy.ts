import { type NextRequest, NextResponse } from "next/server";
import { authSettings, isAuthenticated } from "@/lib/auth";
import { getDb } from "@/lib/db";

export function proxy(request: NextRequest) {
  const settings = authSettings(getDb());
  if (isAuthenticated(request, settings)) return NextResponse.next();

  const path = request.nextUrl.pathname;
  const headers = { "Cache-Control": "no-store" };
  if (path === "/api" || path.startsWith("/api/")) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
  }
  return NextResponse.redirect(new URL("/unlock", request.url), { headers });
}

export const config = {
  matcher: ["/((?!api/auth/?$|unlock/?$|_next/|icon\\.svg$|favicon\\.ico$).*)"],
};
