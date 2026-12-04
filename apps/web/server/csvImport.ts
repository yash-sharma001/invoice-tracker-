/** CSV/bulk invoice import — row validation, in-batch + existing-row dedup,
 * and the shared insert-row shaper `toInsert` (also used by createInvoice in
 * server/resolvers.ts). Takes `companyId` as a plain argument — the caller
 * (a resolver) is responsible for auth before calling in. */
import { sql } from "./db";
import { validateInvoiceInput } from "../lib/validateInvoice";

export function toInsert(input: any) {
  const direction = String(input.direction ?? "PAYABLE").toLowerCase();
  const o: Record<string, unknown> = {
    invoice_number: String(input.invoiceNumber),
    description: input.description ? String(input.description).trim() : null,
    extracted_text: input.extractedText ? String(input.extractedText) : null,
    direction,
    invoice_date: String(input.invoiceDate),
    due_date: String(input.dueDate),
    amount: Number(input.amount),
    tax_amount: Number(input.taxAmount ?? 0),
    department: String(input.department),
    source: ["manual", "csv", "ocr"].includes(input.source) ? input.source : "manual",
  };
  if (direction === "receivable") {
    if (!input.customerId) throw new Error("A receivable needs a customer");
    o.customer_id = String(input.customerId);
    o.collection_status = String(input.collectionStatus ?? "DRAFT").toLowerCase();
  } else {
    if (!input.vendorId) throw new Error("A payable needs a vendor");
    o.vendor_id = String(input.vendorId);
    if (input.purchaseOrderId) o.po_id = String(input.purchaseOrderId);
  }
  return o;
}

/** Insert one invoice row (toInsert shape) for this company; returns its id. */
export async function insertInvoice(companyId: string, o: Record<string, unknown>): Promise<string> {
  const row = { ...o, company_id: companyId };
  const [r] = await sql`INSERT INTO invoices ${sql(row as any)} RETURNING id`;
  return r.id;
}

export async function importInvoicesRows(
  companyId: string,
  rows: any[],
): Promise<{ created: number; failed: number; errors: { row: number; message: string }[]; ids: string[] }> {
  const vendorIds: Set<string> = new Set(
    (await sql`SELECT id FROM vendors WHERE company_id = ${companyId}`).map((v: any) => v.id),
  );
  const existingKeys: Set<string> = new Set(
    (await sql`SELECT vendor_id, invoice_number FROM invoices WHERE company_id = ${companyId} AND vendor_id IS NOT NULL`)
      .map((r: any) => `${r.vendor_id}|${r.invoice_number}`),
  );
  const errors: { row: number; message: string }[] = [];
  const valid: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  rows.forEach((input, i) => {
    const problem = validateInvoiceInput(input, vendorIds);
    if (problem) {
      errors.push({ row: i + 1, message: problem });
      return;
    }
    const key = `${input.vendorId}|${String(input.invoiceNumber)}`;
    if (existingKeys.has(key) || seen.has(key)) {
      errors.push({
        row: i + 1,
        message: `Duplicate invoice "${input.invoiceNumber}" for this vendor — skipped`,
      });
      return;
    }
    seen.add(key);
    valid.push({ ...toInsert(input), company_id: companyId });
  });
  let ids: string[] = [];
  if (valid.length) {
    // Same column set on every row (toInsert always sets po_id only when present) —
    // normalise so the multi-row insert has one shape.
    const cols = Array.from(new Set(valid.flatMap((o) => Object.keys(o))));
    const norm = valid.map((o) => Object.fromEntries(cols.map((c) => [c, o[c] ?? null])));
    const inserted = await sql`INSERT INTO invoices ${sql(norm as any, cols)} RETURNING id`;
    ids = inserted.map((r: any) => r.id);
  }
  return { created: ids.length, failed: errors.length, errors, ids };
}
