/**
 * Port of services/notification-service: the daily jobs (overdue sweep +
 * digest, customer reminders) and the one-off emails (invoice PDF, payment
 * receipt, demo request). The daily jobs run from /api/cron/daily (a Vercel
 * Cron Job), the one-offs inline from the resolvers/routes.
 */
import { sql } from "./db";
import { sendEmail } from "./email";

const inr = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");
const REMINDER_EVERY_DAYS = Number(process.env.CUSTOMER_REMINDER_EVERY_DAYS ?? 2);
const todayIso = () => new Date().toISOString().slice(0, 10);

export function sendInvoiceEmail(p: { customerEmail: string; customerName: string; invoiceNumber: string; pdf: Buffer }) {
  return sendEmail({
    to: p.customerEmail,
    subject: `Invoice ${p.invoiceNumber} from your supplier`,
    text: `Hi ${p.customerName},\n\nPlease find attached invoice ${p.invoiceNumber}.\n\nThank you!\n`,
    attachment: { filename: `${p.invoiceNumber}.pdf`, content: p.pdf, contentType: "application/pdf" },
  });
}

export function sendPaymentReceipt(p: { customerEmail: string; customerName: string; invoiceNumber: string; amount: number; paidAt: string }) {
  return sendEmail({
    to: p.customerEmail,
    subject: `Payment received — invoice ${p.invoiceNumber}`,
    text: `Hi ${p.customerName},\n\nWe've received your payment of ${p.amount} for invoice ${p.invoiceNumber} on ${p.paidAt}. Thank you!\n`,
  });
}

export async function sendDemoRequestEmails(r: {
  company_name: string; contact_name: string; work_email: string; company_size?: string | null; message?: string | null;
}) {
  const to = (process.env.PLATFORM_EMAIL_TO ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const sentTeam = to.length
    ? await sendEmail({
        to: to[0],
        subject: `Demo request — ${r.company_name}`,
        text: `${r.contact_name} at ${r.company_name} (${r.work_email}) asked for a demo.\n\nCompany size: ${r.company_size || "not given"}\n\nMessage:\n${r.message || "(none)"}\n`,
      })
    : false;
  const customerNotified = await sendEmail({
    to: r.work_email,
    subject: "We've got your request — Qlens demo",
    text: `Hi ${r.contact_name},\n\nThanks for your interest in Qlens for ${r.company_name}. Our team will get back to you within a business day to find a time that works.\n\nIn the meantime, feel free to reply here with anything you'd like us to walk through.\n`,
  });
  return { sent: sentTeam, customer_notified: customerNotified };
}

/** Plain-text digest of newly overdue invoices for one company. */
export function formatDigest(rows: { invoice_number: string; due_date: string; amount: string | number; party: string }[]) {
  if (!rows.length) return { subject: "Overdue sweep: nothing overdue", body: "All invoices are within terms." };
  const byParty = new Map<string, typeof rows>();
  for (const r of rows) byParty.set(r.party, [...(byParty.get(r.party) ?? []), r]);
  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  const lines = [`${rows.length} invoices newly overdue — ${inr(total)} total`, ""];
  const groups = [...byParty.entries()].sort(
    (a, b) => b[1].reduce((s, i) => s + Number(i.amount), 0) - a[1].reduce((s, i) => s + Number(i.amount), 0),
  );
  for (const [party, items] of groups) {
    lines.push(`  ${party}: ${items.length} invoice(s), ${inr(items.reduce((s, i) => s + Number(i.amount), 0))}`);
    for (const i of items) lines.push(`    - ${i.invoice_number} due ${i.due_date} · ${inr(Number(i.amount))}`);
  }
  return { subject: `Overdue sweep: ${rows.length} invoices flagged`, body: lines.join("\n") };
}

/** Mark unpaid past-due invoices `overdue`; per-company digest to that
 * company's own digest_emails; tell vendors of overdue payables. */
export async function overdueSweep() {
  const today = todayIso();
  const rows = await sql`
    SELECT i.id, i.company_id, i.invoice_number, i.due_date, i.amount, i.direction,
           COALESCE(v.name, c.name, 'Unknown') AS party, v.name AS vendor_name, v.email AS vendor_email,
           co.name AS company_name, co.digest_emails
    FROM invoices i
    LEFT JOIN vendors v ON v.id = i.vendor_id
    LEFT JOIN customers c ON c.id = i.customer_id
    JOIN companies co ON co.id = i.company_id
    WHERE i.payment_status = 'unpaid' AND i.due_date < ${today} AND co.status = 'active'`;
  if (rows.length) {
    await sql`UPDATE invoices SET payment_status = 'overdue' WHERE id IN ${sql(rows.map((r) => r.id))}`;
  }
  const byCompany = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) byCompany.set(r.company_id, [...(byCompany.get(r.company_id) ?? []), r]);
  let digestsSent = 0;
  for (const companyRows of byCompany.values()) {
    const recipients: string[] = companyRows[0].digest_emails ?? [];
    if (!recipients.length) continue;
    const { subject, body } = formatDigest(companyRows as any);
    for (const to of recipients) digestsSent += Number(await sendEmail({ to, subject, text: body }));
  }
  let vendorNotified = 0;
  for (const r of rows) {
    if (r.direction !== "payable" || !r.vendor_email) continue;
    vendorNotified += Number(
      await sendEmail({
        to: r.vendor_email,
        subject: `Invoice ${r.invoice_number} is now overdue — ${r.company_name}`,
        text: `Hi ${r.vendor_name ?? "there"},\n\n${r.company_name}'s records show invoice ${r.invoice_number} (due ${r.due_date}, amount ${r.amount}) is now overdue on our end. We're working on getting this paid — thanks for your patience.\n`,
      }),
    );
  }
  return { as_of: today, swept: rows.length, digests_sent: digestsSent, vendor_notified: vendorNotified };
}

/** Email customers about overdue receivables, again every N days until paid. */
export async function customerReminders() {
  const today = todayIso();
  const cutoff = new Date(Date.now() - REMINDER_EVERY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const rows = await sql`
    SELECT i.id, i.invoice_number, i.due_date, i.amount, i.reminder_count,
           c.name AS customer_name, c.email AS customer_email, co.name AS company_name
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    JOIN companies co ON co.id = i.company_id
    WHERE i.direction = 'receivable' AND i.payment_status IN ('unpaid', 'overdue')
      AND i.due_date < ${today} AND co.status = 'active'
      AND (i.last_reminder_on IS NULL OR i.last_reminder_on <= ${cutoff})`;
  let sent = 0;
  let skipped = 0;
  for (const r of rows) {
    if (!r.customer_email) {
      skipped++;
      continue;
    }
    const days = Math.round((Date.parse(today) - Date.parse(r.due_date)) / 86_400_000);
    const company = r.company_name || "your supplier";
    const ok = await sendEmail({
      to: r.customer_email,
      subject: `Reminder: invoice ${r.invoice_number} is overdue — ${company}`,
      text: `Hi ${r.customer_name ?? "there"},\n\n${company} is following up: invoice ${r.invoice_number} (amount ${r.amount}) was due on ${r.due_date} and is now ${days} day(s) overdue. Please arrange payment at your earliest convenience. If you've already paid, please ignore this message.\n`,
    });
    if (!ok) {
      skipped++;
      continue;
    }
    await sql`UPDATE invoices SET last_reminder_on = ${today}, reminder_count = ${(r.reminder_count ?? 0) + 1} WHERE id = ${r.id}`;
    sent++;
  }
  return { eligible: rows.length, sent, skipped };
}
