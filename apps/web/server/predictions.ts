/**
 * Attaches duplicateFlag / delayPrediction onto already-mapped invoice rows —
 * one batched read of duplicate_flags + delay_predictions per page (by id,
 * never per row), plus the matched invoices' summary fields.
 */
import { sql } from "./db";
import { mapDuplicateFlag, mapDelayPrediction } from "./mappers";

export async function delayPredictionsById(companyId: string, ids: string[]): Promise<Record<string, any>> {
  if (!ids.length) return {};
  const rows = await sql`
    SELECT invoice_id, delay_probability, predicted_delay_days, model_version, explanation
    FROM delay_predictions WHERE company_id = ${companyId} AND invoice_id IN ${sql(ids)}`;
  return Object.fromEntries(rows.map((r: any) => [r.invoice_id, r]));
}

export async function duplicateFlagsById(companyId: string, ids: string[]): Promise<Record<string, any>> {
  if (!ids.length) return {};
  const rows = await sql`
    SELECT invoice_id, matched_invoice_id, confidence_score, reviewed_status, reason, explanation
    FROM duplicate_flags WHERE company_id = ${companyId} AND invoice_id IN ${sql(ids)}`;
  return Object.fromEntries(rows.map((r: any) => [r.invoice_id, r]));
}

export async function attachPredictions<T extends { id: string }>(rows: T[], companyId: string): Promise<T[]> {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const [dupFlags, delays] = await Promise.all([
    duplicateFlagsById(companyId, ids),
    delayPredictionsById(companyId, ids),
  ]);

  const matchedIds = Array.from(
    new Set(Object.values(dupFlags).map((f: any) => f.matched_invoice_id).filter(Boolean)),
  ) as string[];
  let matchedById: Record<string, any> = {};
  if (matchedIds.length) {
    const matched = await sql`
      SELECT i.id, i.invoice_number, i.amount, i.tax_amount, i.invoice_date,
             (SELECT row_to_json(x) FROM (SELECT id, name FROM vendors WHERE id = i.vendor_id) x) AS vendor
      FROM invoices i WHERE i.company_id = ${companyId} AND i.id IN ${sql(matchedIds)}`;
    matchedById = Object.fromEntries(matched.map((inv: any) => [inv.id, inv]));
  }

  return rows.map((row) => ({
    ...row,
    duplicateFlag: mapDuplicateFlag(dupFlags[row.id], matchedById[dupFlags[row.id]?.matched_invoice_id]),
    delayPrediction: mapDelayPrediction(delays[row.id]),
  }));
}
