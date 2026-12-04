import { NextResponse } from "next/server";
import { readClaims } from "@/server/session";

/** Lets the client restore {user, role, exp} from the httpOnly cookie on page load. */
export async function GET() {
  const claims = await readClaims();
  if (!claims) return NextResponse.json({ session: null });
  return NextResponse.json({ session: { user: claims.user, role: claims.role, exp: claims.exp * 1000 } });
}
