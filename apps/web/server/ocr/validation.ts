/**
 * Confidence + arithmetic checks (port of ocr-service app/validation.py).
 * `valid` gates "hand back to the browser to commit" vs the review queue.
 * Financial fields (amounts, dates that drive due-date math) hold to a higher
 * confidence bar than descriptive fields.
 */
import { ocrConfig } from "./config";

const FINANCIAL = new Set(["amount", "tax_amount", "invoice_date"]);
const REQUIRED = ["vendor_name", "invoice_number", "amount"];
// buyer_name only feeds the payable/receivable guess (match.ts); due_date is
// routinely absent (payment terms instead) and derived by the app — a 0
// confidence on either shouldn't block an otherwise-clean invoice.
const INFORMATIONAL = new Set(["buyer_name", "due_date"]);

export function validate(extracted: Record<string, any>): { valid: boolean; issues: string[] } {
  const { confFinancial, confOther, arithmeticTolerance } = ocrConfig();
  const issues: string[] = [];

  for (const [field, conf] of Object.entries((extracted.field_confidences ?? {}) as Record<string, number>)) {
    if (INFORMATIONAL.has(field)) continue;
    const need = FINANCIAL.has(field) ? confFinancial : confOther;
    if (conf < need) issues.push(`low confidence on ${field}: ${conf.toFixed(2)} (need ${need.toFixed(2)})`);
  }

  const missing = REQUIRED.filter((f) => extracted[f] === null || extracted[f] === undefined || extracted[f] === "");
  if (missing.length) issues.push(`missing required field(s): ${missing.join(", ")}`);

  const items: any[] = extracted.line_items ?? [];
  if (items.length) {
    const lineTotal = items.reduce((n, li) => n + (Number(li?.line_amount) || 0), 0);
    // `amount` is the pre-tax figure (see extract()) — same basis as line_amount.
    const amount = Number(extracted.amount) || 0;
    if (Math.abs(lineTotal - amount) > arithmeticTolerance) {
      issues.push(`line items (${lineTotal.toFixed(2)}) != amount (${amount.toFixed(2)})`);
    }
  }

  return { valid: issues.length === 0, issues };
}
