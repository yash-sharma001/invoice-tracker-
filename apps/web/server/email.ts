/**
 * Outbound email over SMTP (Gmail app password, Brevo, Resend SMTP, …).
 * Replaces notification-service + RabbitMQ: sends happen inline, best-effort —
 * a failed send is logged and returns false, it never throws into the caller.
 *
 *   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASSWORD, SMTP_STARTTLS (1), EMAIL_FROM
 * No SMTP_HOST -> nothing is sent; the message is logged instead.
 */
import nodemailer, { type Transporter } from "nodemailer";

let transport: Transporter | null = null;

function getTransport(): Transporter | null {
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  if (transport) return transport;
  const port = Number(process.env.SMTP_PORT ?? 587);
  const starttls = !["0", "false", ""].includes(String(process.env.SMTP_STARTTLS ?? "1").toLowerCase());
  transport = nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // implicit TLS; otherwise STARTTLS below
    requireTLS: port !== 465 && starttls,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return transport;
}

export interface Email {
  to: string;
  subject: string;
  text: string;
  attachment?: { filename: string; content: Buffer; contentType: string };
}

export async function sendEmail(msg: Email): Promise<boolean> {
  if (!msg.to) return false;
  const t = getTransport();
  if (!t) {
    console.warn(`[email] SMTP_HOST unset — not sent to ${msg.to}: ${msg.subject}\n${msg.text}`);
    return false;
  }
  try {
    await t.sendMail({
      from: process.env.EMAIL_FROM || process.env.SMTP_USER || "no-reply@localhost",
      to: msg.to,
      subject: msg.subject,
      text: msg.text,
      attachments: msg.attachment ? [msg.attachment] : undefined,
    });
    return true;
  } catch (err) {
    console.error(`[email] send to ${msg.to} failed: ${(err as Error).message}`);
    return false;
  }
}
