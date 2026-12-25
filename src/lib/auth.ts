import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import type { Db } from "./db";

export const sessionCookie = "pf_session";
const sessionAge = 7 * 24 * 60 * 60;
export const minimumPasswordLength = 8;
export const maximumPasswordLength = 1024;

type AuthSettings = {
  enabled: 0 | 1;
  password_hash: string | null;
  session_secret: string | null;
  session_version: number;
};

export function authSettings(db: Db) {
  return db.prepare("SELECT enabled, password_hash, session_secret, session_version FROM auth_settings WHERE id=1")
    .get() as AuthSettings;
}

export function hashPassword(password: string) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export function verifyPassword(password: unknown, stored: string | null) {
  if (typeof password !== "string" || password.length > maximumPasswordLength || !stored) return false;
  const match = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(stored);
  if (!match) return false;
  const hash = scryptSync(password, Buffer.from(match[1], "hex"), 64);
  return timingSafeEqual(hash, Buffer.from(match[2], "hex"));
}

export function setPassword(db: Db, password: string | null) {
  db.prepare(`UPDATE auth_settings SET enabled=?, password_hash=?, session_secret=?,
    session_version=session_version+1, updated_at=CURRENT_TIMESTAMP WHERE id=1`)
    .run(Number(password !== null), password === null ? null : hashPassword(password),
      password === null ? null : randomBytes(32).toString("hex"));
  return authSettings(db);
}

function signature(payload: string, secret: string) {
  return createHmac("sha256", Buffer.from(secret, "hex")).update(payload).digest();
}

function createSession(settings: AuthSettings) {
  if (!settings.session_secret) throw new Error("Missing session secret.");
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v: settings.session_version, iat, exp: iat + sessionAge })).toString("base64url");
  return `${payload}.${signature(payload, settings.session_secret).toString("base64url")}`;
}

export function isAuthenticated(request: NextRequest, settings: AuthSettings) {
  if (!settings.enabled) return true;
  const session = request.cookies.get(sessionCookie)?.value;
  if (!session || !settings.session_secret || session.length > 512) return false;
  const parts = /^([\w-]+)\.([\w-]{43})$/.exec(session);
  if (!parts) return false;
  const [, payload, signed] = parts;
  const actual = Buffer.from(signed, "base64url");
  if (actual.toString("base64url") !== signed || !timingSafeEqual(actual, signature(payload, settings.session_secret))) return false;
  try {
    const { v, iat, exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const now = Math.floor(Date.now() / 1000);
    return v === settings.session_version && Number.isSafeInteger(iat) && Number.isSafeInteger(exp) &&
      iat <= now && exp === iat + sessionAge && exp > now;
  } catch {
    return false;
  }
}

export function sessionCookieOptions(request: NextRequest, settings?: AuthSettings) {
  return {
    name: sessionCookie, value: settings ? createSession(settings) : "",
    httpOnly: true, sameSite: "lax" as const, path: "/", maxAge: settings ? sessionAge : 0,
    secure: request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https",
  };
}
