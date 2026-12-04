import { setUserActive, AccountError } from "@/server/accounts";
import { requireAdminSession, fail } from "@/server/session";

export const runtime = "nodejs";

/** Activate / deactivate a teammate. */
export async function PATCH(req: Request, props: { params: Promise<{ username: string }> }) {
  const gate = await requireAdminSession();
  if ("error" in gate) return gate.error;
  const { username } = await props.params;
  const payload = await req.json().catch(() => null);
  const active = Boolean(payload?.active);
  if (!active && username === gate.claims.user) return fail(400, "You can't deactivate your own account");
  try {
    return Response.json(await setUserActive(gate.claims.companyId, username, active));
  } catch (e) {
    if (e instanceof AccountError) return fail(404, e.message);
    throw e;
  }
}
