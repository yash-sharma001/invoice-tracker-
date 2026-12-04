import { sql } from "@/server/db";
import { sendDemoRequestEmails } from "@/server/notifications";

/**
 * Public lead-gen form on the landing page's "Book a demo" — no session, no
 * company scope. Saved to demo_requests (super admin reads it via the
 * demoRequests query) and emailed to PLATFORM_EMAIL_TO + a confirmation to
 * the prospect (best-effort).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fail = (status: number, message: string) => Response.json({ error: message }, { status });

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const companyName = String(body?.companyName ?? "").trim().slice(0, 200);
  const contactName = String(body?.contactName ?? "").trim().slice(0, 200);
  const workEmail = String(body?.workEmail ?? "").trim().slice(0, 200);
  const companySize = body?.companySize ? String(body.companySize).trim().slice(0, 50) : null;
  const message = body?.message ? String(body.message).trim().slice(0, 4000) : null;

  if (!companyName || !contactName || !workEmail) {
    return fail(400, "Company name, your name, and work email are required.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(workEmail)) {
    return fail(400, "That doesn't look like a valid email address.");
  }

  try {
    await sql`
      INSERT INTO demo_requests (company_name, contact_name, work_email, company_size, message)
      VALUES (${companyName}, ${contactName}, ${workEmail}, ${companySize}, ${message})`;
  } catch (e) {
    console.error("demo-request insert failed:", e);
    return fail(502, "Couldn't save your request — please try again.");
  }

  const r = await sendDemoRequestEmails({
    company_name: companyName, contact_name: contactName, work_email: workEmail, company_size: companySize, message,
  });
  return Response.json({ ok: true, sent: r.sent });
}
