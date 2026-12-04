/**
 * Fire-and-forget security event log — failed logins, invalid/rejected
 * sessions and forbidden-role attempts (audit_logs table, never read by the app).
 */
import { sql } from "./db";

export function logSecurityEvent(
  eventType: string,
  detail: Record<string, unknown>,
  companyId: string | null = null,
): void {
  if (!process.env.DATABASE_URL) return;
  sql`INSERT INTO audit_logs (event_type, detail, company_id) VALUES (${eventType}, ${sql.json(detail as any)}, ${companyId})`
    .catch((err: unknown) => console.error("audit log failed:", eventType, err));
}
