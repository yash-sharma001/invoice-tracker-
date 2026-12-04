import { listUsers, createUser, AccountError } from "@/server/accounts";
import { requireAdminSession, fail } from "@/server/session";

export const runtime = "nodejs";

export async function GET() {
  const gate = await requireAdminSession();
  if ("error" in gate) return gate.error;
  return Response.json({ users: await listUsers(gate.claims.companyId) });
}

/** Admin creates a teammate directly (username + initial password). */
export async function POST(req: Request) {
  const gate = await requireAdminSession();
  if ("error" in gate) return gate.error;
  const { username, password, role, email } = await req.json().catch(() => ({}));
  if (role === "super_admin") return fail(400, "unsupported role: super_admin");
  try {
    const u = await createUser(gate.claims.companyId, username, password, role, email);
    return Response.json({ username: u.username, role: u.role, email: u.email });
  } catch (e) {
    if (e instanceof AccountError) return fail(400, e.message);
    throw e;
  }
}
