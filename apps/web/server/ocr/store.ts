/**
 * The OCR pipeline's database access (replaces ocr-service app/hasura.py).
 * Every query is scoped by company_id explicitly — there is no row-level
 * permission layer underneath any more.
 */
import { sql } from "../db";

export interface PossibleDuplicate {
  id: string;
  invoice_number: string;
  invoice_date: string | null;
  amount: number | null;
  vendor_name: string | null;
}

/** -> {name, aliases} for this tenant. `name` is "" until an admin sets it. */
export async function fetchCompanySettings(companyId: string): Promise<{ name: string; aliases: string[] }> {
  const rows = await sql`select name, aliases from companies where id = ${companyId}`;
  const r = rows[0];
  return { name: r?.name || "", aliases: r?.aliases || [] };
}

/** This company's committed invoices with this exact number — the usual sign
 * the same document was uploaded again. */
export async function findExistingByNumber(invoiceNumber: string, companyId: string): Promise<PossibleDuplicate[]> {
  const n = (invoiceNumber || "").trim();
  if (!n) return [];
  const rows = await sql`
    select i.id, i.invoice_number, i.invoice_date, i.amount, v.name as vendor_name
      from invoices i
      left join vendors v on v.id = i.vendor_id and v.company_id = i.company_id
     where i.company_id = ${companyId} and i.invoice_number = ${n}
     order by i.created_at desc
     limit 3`;
  return rows.map((r) => ({
    id: r.id,
    invoice_number: r.invoice_number,
    invoice_date: r.invoice_date ?? null,
    amount: r.amount !== null && r.amount !== undefined ? Number(r.amount) : null,
    vendor_name: r.vendor_name ?? null,
  }));
}

export interface ReviewDraft {
  extracted_fields: object;
  source_map: unknown[];
  full_text: string;
  filename: string | null;
  direction: string | null;
  counterparty_name: string | null;
}

/** Writes a draft to review_queue (status defaults to 'pending'); returns its id. */
export async function insertReviewQueue(draft: ReviewDraft, issues: string[], companyId: string): Promise<string> {
  const rows = await sql`
    insert into review_queue (invoice_draft, issues, company_id)
    values (${sql.json(draft as any)}, ${issues}::text[], ${companyId})
    returning id`;
  return rows[0].id;
}
