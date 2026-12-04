import { createInvite, AccountError } from "@/server/accounts";
import { requireAdminSession, fail, publicOrigin } from "@/server/session";

export const runtime = "nodejs";

/** Admin invites a teammate by email (link is emailed and also returned). */
export async function POST(req: Request) {
  const gate = await requireAdminSession();
  if ("error" in gate) return gate.error;
  const { email, role } = await req.json().catch(() => ({}));
  try {
    return Response.json(await createInvite(gate.claims.companyId, gate.claims.user, email, role, publicOrigin(req)));
  } catch (e) {
    if (e instanceof AccountError) return fail(400, e.message);
    throw e;
  }
}
