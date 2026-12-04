import { headers } from "next/headers";
import { sql } from "@/server/db";
import { readClaims } from "@/server/session";
import { logSecurityEvent } from "@/server/audit";

/**
 * Creates a Razorpay Payment Link for an approved, unpaid payable — amount,
 * vendor name/email and invoice number are all pulled server-side from the
 * invoice, never re-typed. Finance completes payment on Razorpay's checkout;
 * /api/payments/webhook marks the invoice paid once Razorpay confirms it.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KEY_ID = process.env.RAZORPAY_KEY_ID ?? "";
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET ?? "";

const fail = (status: number, message: string) => Response.json({ error: message }, { status });

export async function POST(req: Request) {
  const claims = await readClaims();
  if (!claims) return fail(401, "Sign in to continue.");
  if (!["finance_user", "admin"].includes(claims.role)) {
    logSecurityEvent(
      "forbidden_role",
      { user: claims.user, role: claims.role, requiredRoles: ["finance_user", "admin"], route: "payments/create-link" },
      claims.companyId || null,
    );
    return fail(403, `Paying invoices needs role finance_user or admin (you are ${claims.role}).`);
  }

  if (!KEY_ID || !KEY_SECRET) {
    return fail(501, "Payment gateway not configured — set RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET.");
  }

  const body = await req.json().catch(() => null);
  const invoiceId = body?.invoiceId;
  if (!invoiceId) return fail(400, "invoiceId is required.");

  let inv: any;
  try {
    [inv] = await sql`
      SELECT i.invoice_number, i.amount, i.tax_amount, i.approval_status, i.payment_status, i.direction,
             v.name AS vendor_name, v.email AS vendor_email
      FROM invoices i LEFT JOIN vendors v ON v.id = i.vendor_id
      WHERE i.id = ${invoiceId} AND i.company_id = ${claims.companyId}`;
  } catch (e) {
    console.error("payments/create-link invoice lookup failed:", e);
    return fail(502, "Couldn't load this invoice — please try again.");
  }
  if (!inv) return fail(404, "Invoice not found.");
  if (inv.direction === "receivable") {
    return fail(400, "This is a receivable — nothing to pay out. Record the receipt instead.");
  }
  if (inv.approval_status !== "approved") {
    return fail(400, "This invoice isn't approved yet — it can't be paid until approval completes.");
  }
  if (inv.payment_status === "paid") return fail(400, "This invoice is already paid.");

  const amountPaise = Math.round((Number(inv.amount) + Number(inv.tax_amount)) * 100);
  const origin = (await headers()).get("origin") ?? "";

  let resp: Response;
  try {
    resp = await fetch("https://api.razorpay.com/v1/payment_links", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString("base64")}`,
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: "INR",
        accept_partial: false,
        description: `Invoice ${inv.invoice_number}`,
        customer: { name: inv.vendor_name ?? "Vendor", email: inv.vendor_email || undefined },
        notify: { email: Boolean(inv.vendor_email), sms: false },
        // Razorpay requires reference_id to be unique per account (not just per
        // open link, so a retry after an abandoned checkout would otherwise
        // collide) and caps it at 40 chars — invoiceId (a UUID) is already 36,
        // leaving room for only a short suffix.
        // ponytail: 3-char base36 suffix ~ 46k values, fine for manual retries
        // seconds apart; swap for a DB-stored link id if concurrent retries ever collide.
        reference_id: `${invoiceId}-${Date.now().toString(36).slice(-3)}`,
        callback_url: origin ? `${origin}/invoices/${invoiceId}` : undefined,
        callback_method: origin ? "get" : undefined,
      }),
    });
  } catch {
    return fail(502, "Razorpay is unreachable.");
  }
  const link = await resp.json().catch(() => null);
  if (!resp.ok || !link?.short_url) {
    return fail(502, `Razorpay error: ${link?.error?.description ?? resp.status}`);
  }
  return Response.json({ url: link.short_url as string });
}
