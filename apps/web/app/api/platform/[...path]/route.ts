import {
  platformOverview, platformCompanies, listUsers, setCompanyStatus, deleteUser, transferAdmin, AccountError,
} from "@/server/accounts";
import { readClaims, fail } from "@/server/session";

/** Super-admin platform API (was auth-service /platform/*). */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handle(req: Request, props: { params: Promise<{ path: string[] }> }) {
  const claims = await readClaims();
  if (!claims) return fail(401, "Sign in as super admin.");
  if (claims.role !== "super_admin") return fail(403, "Needs role: super_admin");
  const { path } = await props.params;
  const [a, id, b, user] = path;
  const m = req.method;
  try {
    if (m === "GET" && a === "overview" && !id) return Response.json(await platformOverview());
    if (a !== "companies") return fail(404, "Not found");
    if (m === "GET" && !id) return Response.json({ companies: await platformCompanies() });
    if (m === "GET" && b === "users" && !user) return Response.json({ users: await listUsers(id) });
    if (m === "PATCH" && id && !b) {
      const { status } = await req.json().catch(() => ({}));
      await setCompanyStatus(id, String(status));
      return Response.json({ ok: true });
    }
    if (m === "DELETE" && id && !b) {
      await setCompanyStatus(id, "deleted"); // soft delete
      return Response.json({ ok: true });
    }
    if (m === "DELETE" && b === "users" && user) {
      await deleteUser(id, user);
      return Response.json({ ok: true });
    }
    if (m === "POST" && b === "transfer-admin") {
      const { username } = await req.json().catch(() => ({}));
      await transferAdmin(id, String(username));
      return Response.json({ ok: true });
    }
    return fail(404, "Not found");
  } catch (e) {
    if (e instanceof AccountError) return fail(400, e.message);
    throw e;
  }
}

export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
