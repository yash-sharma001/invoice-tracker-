/**
 * Session cookie helpers. The session is the same HS256 JWT the app always
 * used (server/jwt.ts), signed with SESSION_SECRET and kept in the httpOnly
 * `it_session` cookie — page JS never sees it.
 */
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE } from "./auth";
import { signHS256, verifyHS256, type Claims } from "./jwt";

export const SESSION_TTL_SECONDS = Number(process.env.SESSION_TTL_SECONDS ?? 8 * 3600);

/** The signing key. HASURA_GRAPHQL_JWT_SECRET is still accepted for
 * compatibility with older env files. */
export function sessionSecret(): string {
  const s = process.env.SESSION_SECRET || process.env.HASURA_GRAPHQL_JWT_SECRET || "";
  if (process.env.NODE_ENV === "production" && (!s || s.length < 32 || s.includes("dev-"))) {
    throw new Error("SESSION_SECRET must be set to a random string of at least 32 characters");
  }
  return s || "dev-only-session-secret-change-me-0123456789";
}

export function mintSession(user: { username: string; role: string; company_id: string }) {
  const now = Math.floor(Date.now() / 1000);
  const token = signHS256(
    { sub: user.username, iat: now, exp: now + SESSION_TTL_SECONDS, role: user.role, user: user.username, companyId: user.company_id },
    sessionSecret(),
    SESSION_TTL_SECONDS,
  );
  return { token, exp: (now + SESSION_TTL_SECONDS) * 1000 };
}

/** JSON response that also sets the session cookie. */
export function withSession(body: Record<string, unknown>, user: { username: string; role: string; company_id: string }) {
  const { token, exp } = mintSession(user);
  const res = NextResponse.json({ ...body, user: user.username, role: user.role, exp });
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  return res;
}

/** Verified claims from the request's cookie, or null. */
export async function readClaims(): Promise<Claims | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? verifyHS256(token, sessionSecret()) : null;
}

export const fail = (status: number, message: string) => Response.json({ error: message }, { status });

/** Claims for an admin of a company, or an error Response to return. */
export async function requireAdminSession(): Promise<{ claims: Claims } | { error: Response }> {
  const claims = await readClaims();
  if (!claims) return { error: fail(401, "Sign in as admin to manage users.") };
  if (claims.role !== "admin" || !claims.companyId) return { error: fail(403, "Needs role: admin") };
  return { claims };
}

/** Origin the browser used (for links in emails). */
export function publicOrigin(req: Request): string {
  return (process.env.APP_URL || process.env.WEB_URL || new URL(req.url).origin).replace(/\/$/, "");
}
