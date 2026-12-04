import { cookies } from "next/headers";
import { verifyHS256, type Claims } from "@/server/jwt";
import { sessionSecret } from "@/server/session";
import { SESSION_COOKIE } from "@/server/auth";
import { logSecurityEvent } from "@/server/audit";
import { extractDocument } from "@/server/ocr";

/**
 * Single-document upload (PDF / image) -> extracted invoice draft. Runs the
 * OCR/extraction pipeline in-process (server/ocr) — no separate service.
 * Enforces the session + role the same way /api/graphql does. Returns
 * {extracted_fields, source_map, full_text, possible_duplicate, direction,
 *  counterparty_name, direction_detected, valid, issues, review_queue_id}.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BYTES = 20 * 1024 * 1024;

const fail = (status: number, message: string) => Response.json({ error: message }, { status });

export async function POST(req: Request) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) {
    logSecurityEvent("auth_required_rejected", { route: "ocr" });
    return fail(401, "Sign in to continue.");
  }
  const claims: Claims | null = verifyHS256(token, sessionSecret());
  if (!claims) {
    logSecurityEvent("invalid_session", { reason: "bad_or_expired_token", route: "ocr" });
    return fail(401, "Your session has expired — sign in again.");
  }
  if (!["finance_user", "admin"].includes(claims.role)) {
    logSecurityEvent(
      "forbidden_role",
      { user: claims.user, role: claims.role, requiredRoles: ["finance_user", "admin"], route: "ocr" },
      claims.companyId || null,
    );
    return fail(403, `Adding invoices needs role finance_user or admin (you are ${claims.role}).`);
  }
  if (!claims.companyId) return fail(401, "No company on this session — sign in again.");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail(400, "Expected a multipart file upload.");
  }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return fail(400, "No file uploaded.");
  if (file.size > MAX_BYTES) return fail(413, "File is larger than 20 MB.");

  try {
    const result = await extractDocument(
      { filename: file.name, contentType: file.type || null, bytes: new Uint8Array(await file.arrayBuffer()) },
      claims.companyId,
    );
    return Response.json(result);
  } catch (e) {
    console.error("ocr: extraction failed", e);
    return fail(500, "Could not process this document.");
  }
}
