import { acceptInvite, AccountError } from "@/server/accounts";
import { withSession, fail } from "@/server/session";

export const runtime = "nodejs";

/** New teammate accepts an invite: creates their account and signs them in. */
export async function POST(req: Request) {
  const { token, username, password } = await req.json().catch(() => ({}));
  try {
    const user = await acceptInvite(token, username, password);
    return withSession({}, user);
  } catch (e) {
    if (e instanceof AccountError) return fail(400, e.message);
    throw e;
  }
}
