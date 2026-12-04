import { registerCompany, AccountError } from "@/server/accounts";
import { withSession, fail } from "@/server/session";

export const runtime = "nodejs";

/** Sign-up: creates a new company + its first admin and signs them in. */
export async function POST(req: Request) {
  const { companyName, username, email, password } = await req.json().catch(() => ({}));
  try {
    const { user } = await registerCompany(companyName, username, password, email);
    return withSession({}, user);
  } catch (e) {
    if (e instanceof AccountError) return fail(400, e.message);
    console.error("register failed", e);
    return fail(500, "Could not create your account — try again.");
  }
}
