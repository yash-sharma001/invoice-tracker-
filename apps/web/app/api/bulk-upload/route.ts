import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { verifyHS256, type Claims } from "@/server/jwt";
import { sessionSecret } from "@/server/session";
import { SESSION_COOKIE } from "@/server/auth";
import { logSecurityEvent } from "@/server/audit";
import { extractDocument } from "@/server/ocr";

/**
 * Bulk document upload, processed synchronously — there is no queue/worker any
 * more. The client (components/upload/BulkDocumentUpload) sends ONE file per
 * request and shows progress across requests, so each request stays well under
 * the serverless time limit. A request may carry up to MAX_FILES files; they're
 * processed in order. Every file lands in the Review Queue (valid or not) —
 * nobody is watching to click "create" the way the single upload works.
 *
 * Response: {jobs: [{job_id, filename, status: "done" | "failed", result}]}.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 3;

const fail = (status: number, message: string) => Response.json({ error: message }, { status });

async function checkAuth(): Promise<{ error: Response | null; claims: Claims | null }> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) {
    logSecurityEvent("auth_required_rejected", { route: "bulk-upload" });
    return { error: fail(401, "Sign in to continue."), claims: null };
  }
  const claims = verifyHS256(token, sessionSecret());
  if (!claims) {
    logSecurityEvent("invalid_session", { reason: "bad_or_expired_token", route: "bulk-upload" });
    return { error: fail(401, "Your session has expired — sign in again."), claims: null };
  }
  if (!["finance_user", "admin"].includes(claims.role)) {
    logSecurityEvent(
      "forbidden_role",
      { user: claims.user, role: claims.role, requiredRoles: ["finance_user", "admin"], route: "bulk-upload" },
      claims.companyId || null,
    );
    return {
      error: fail(403, `Adding invoices needs role finance_user or admin (you are ${claims.role}).`),
      claims: null,
    };
  }
  if (!claims.companyId) return { error: fail(401, "No company on this session — sign in again."), claims: null };
  return { error: null, claims };
}

export async function POST(req: Request) {
  const { error, claims } = await checkAuth();
  if (error || !claims) return error!;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail(400, "Expected a multipart file upload.");
  }
  const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length === 0) return fail(400, "No files uploaded.");
  if (files.length > MAX_FILES) return fail(400, `Too many files in one request — max ${MAX_FILES}.`);
  const tooBig = files.find((f) => f.size > MAX_BYTES);
  if (tooBig) return fail(413, `"${tooBig.name}" is larger than 20 MB.`);

  const jobs = [];
  for (const f of files) {
    const job_id = randomUUID();
    try {
      const result = await extractDocument(
        { filename: f.name, contentType: f.type || null, bytes: new Uint8Array(await f.arrayBuffer()) },
        claims.companyId,
        { alwaysQueue: true },
      );
      jobs.push({ job_id, filename: f.name, status: "done" as const, result });
    } catch (e) {
      // one bad file shouldn't fail the others
      console.error("bulk-upload: extraction failed", f.name, e);
      jobs.push({
        job_id,
        filename: f.name,
        status: "failed" as const,
        result: { valid: false, issues: [(e as Error).message || "processing failed"], review_queue_id: null },
      });
    }
  }
  return Response.json({ jobs });
}
