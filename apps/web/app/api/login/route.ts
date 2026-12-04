import { authenticate } from "@/server/accounts";
import { withSession, fail } from "@/server/session";
import { logSecurityEvent } from "@/server/audit";

export const runtime = "nodejs";

/** Username + password sign-in. Locks an account for 15 min after 5 failures. */
export async function POST(req: Request) {
  const { username, password } = await req.json().catch(() => ({}));
  const user = await authenticate(String(username ?? ""), String(password ?? ""));
  if (!user) {
    logSecurityEvent("login_failed", { user: String(username ?? "").slice(0, 64) });
    return fail(401, "Wrong username or password (or the account is temporarily locked).");
  }
  return withSession({}, user);
}
