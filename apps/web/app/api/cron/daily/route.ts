import { overdueSweep, customerReminders } from "@/server/notifications";

/**
 * Daily job (Vercel Cron, see vercel.json): overdue sweep + digest, then
 * customer reminders. Vercel sends `Authorization: Bearer $CRON_SECRET`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const sweep = await overdueSweep();
  const reminders = await customerReminders();
  return Response.json({ sweep, reminders });
}
