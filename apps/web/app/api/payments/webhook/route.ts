import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "@/server/db";

/**
 * Razorpay webhook — confirms a Payment Link was paid and marks the invoice
 * paid the same way a manual "Mark as paid" does. No session cookie here;
 * Razorpay authenticates itself via the signed body, not a user session.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET ?? "";

function validSignature(rawBody: string, signature: string | null): boolean {
  if (!WEBHOOK_SECRET || !signature) return false;
  const expected = createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  if (!validSignature(rawBody, req.headers.get("x-razorpay-signature"))) {
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }

  const event = JSON.parse(rawBody);
  if (event.event !== "payment_link.paid") return Response.json({ ok: true });

  // reference_id is "<invoiceId>-<suffix>" (see create-link route) — the
  // invoice id is always the first 36 chars (a UUID).
  const invoiceId: string | undefined = event.payload?.payment_link?.entity?.reference_id?.slice(0, 36);
  const payment = event.payload?.payment?.entity;
  if (!invoiceId || !/^[0-9a-f-]{36}$/i.test(invoiceId) || !payment) return Response.json({ ok: true });

  const amountPaid = Number(payment.amount) / 100;
  const paidAt = new Date((payment.created_at ?? Date.now() / 1000) * 1000).toISOString().slice(0, 10);

  await sql.begin(async (tx: any) => {
    const [inv] = await tx`SELECT company_id, payment_status FROM invoices WHERE id = ${invoiceId} FOR UPDATE`;
    if (!inv || inv.payment_status === "paid") return; // unknown, or a redelivered webhook
    await tx`INSERT INTO payments ${tx({
      invoice_id: invoiceId, paid_at: paidAt, amount_paid: amountPaid, company_id: inv.company_id,
    })}`;
    await tx`UPDATE invoices SET payment_status = 'paid' WHERE id = ${invoiceId}`;
  });

  return Response.json({ ok: true });
}
