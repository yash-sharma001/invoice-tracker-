import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/server/auth";
import { lookupUser } from "@/server/accounts";
import { readClaims, withSession } from "@/server/session";

/** Re-issue the session while it's still valid, re-reading role/company so a
 * deactivated user or suspended company is signed out at the next refresh. */
export async function POST() {
  const claims = await readClaims();
  const user = claims ? await lookupUser(claims.user) : null;
  if (!user) {
    const res = NextResponse.json({ session: null }, { status: 401 });
    res.cookies.delete(SESSION_COOKIE);
    return res;
  }
  const res = withSession({}, user);
  const body = await res.clone().json();
  const out = NextResponse.json({ session: { role: body.role, exp: body.exp } });
  for (const c of res.cookies.getAll()) out.cookies.set(c);
  return out;
}
