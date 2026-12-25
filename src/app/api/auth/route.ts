import { type NextRequest, NextResponse } from "next/server";
import { api, ApiError, bodyOf } from "@/lib/api";
import { authSettings, isAuthenticated, maximumPasswordLength, minimumPasswordLength, sessionCookieOptions, setPassword, verifyPassword } from "@/lib/auth";
import { getDb } from "@/lib/db";

function newPassword(value: unknown) {
  if (typeof value !== "string" || value.length < minimumPasswordLength || value.length > maximumPasswordLength) {
    throw new ApiError(`Password must be between ${minimumPasswordLength} and ${maximumPasswordLength} characters.`);
  }
  return value;
}

export function GET(request: NextRequest) {
  return api(() => {
    const settings = authSettings(getDb());
    return { enabled: Boolean(settings.enabled), authenticated: isAuthenticated(request, settings) };
  });
}

export function POST(request: NextRequest) {
  return api(async () => {
    const { action, password, currentPassword, newPassword: replacement } = await bodyOf(request);
    const db = getDb();
    return db.transaction(() => {
      let settings = authSettings(db);
      const response = (issueSession: boolean) => {
        const result = NextResponse.json(
          { enabled: Boolean(settings.enabled), authenticated: !settings.enabled || issueSession },
          { headers: { "Cache-Control": "no-store" } },
        );
        result.cookies.set(sessionCookieOptions(request, issueSession ? settings : undefined));
        return result;
      };

      switch (action) {
        case "logout":
          return response(false);
        case "login":
          if (!settings.enabled) return response(false);
          if (!verifyPassword(password, settings.password_hash)) throw new ApiError("Incorrect password.", 401);
          return response(true);
        case "enable":
          if (settings.enabled) throw new ApiError("Password lock is already enabled.", 409);
          settings = setPassword(db, newPassword(password));
          return response(true);
        case "change_password":
        case "disable":
          if (!settings.enabled) throw new ApiError("Password lock is not enabled.", 409);
          if (!isAuthenticated(request, settings)) throw new ApiError("Authentication required.", 401);
          if (!verifyPassword(currentPassword, settings.password_hash)) throw new ApiError("Incorrect current password.", 401);
          settings = setPassword(db, action === "disable" ? null : newPassword(replacement));
          return response(action === "change_password");
        default:
          throw new ApiError("Unknown authentication action.");
      }
    }).immediate();
  });
}
