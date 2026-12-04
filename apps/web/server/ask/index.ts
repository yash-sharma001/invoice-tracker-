/**
 * The Ask assistant + invoice summaries, in-process (replaces genai-service's
 * POST /query and POST /summarize-invoice). Every query is scoped to companyId.
 */
import { sql } from "../db";
import { handleQuery } from "./rag";
import { summariseInvoice, type InvoiceContext } from "./llm";

export { handleQuery } from "./rag";
export type { AskResult } from "./rag";

/** Natural-language question -> answer text + the invoice ids it refers to. Never throws for
 * a bad/failed query (answers "No matching invoices." instead); throws only if companyId is empty. */
export async function askAssistant(prompt: string, companyId: string): Promise<{ answer: string; invoice_ids: string[] }> {
  if (!companyId) throw new Error("askAssistant: companyId is required");
  const r = await handleQuery(prompt, companyId);
  return { answer: r.answer, invoice_ids: r.invoice_ids };
}

/** Plain-language "what is this invoice" (2-4 sentences; templated without an LLM).
 * Throws "invoice not found" when the id doesn't exist in this company. */
export async function summarizeInvoice(invoiceId: string, companyId: string): Promise<string> {
  if (!companyId) throw new Error("summarizeInvoice: companyId is required");
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error("invoice not found");
  const rows = await sql`
    select i.invoice_number, i.direction, i.amount, i.tax_amount, i.department, i.invoice_date, i.due_date,
           i.approval_status, i.payment_status, i.description, i.extracted_text,
           v.name as vendor_name, c.name as customer_name,
           coalesce((
             select json_agg(json_build_object('description', li.description, 'quantity', li.quantity))
               from invoice_line_items li
              where li.invoice_id = i.id and li.company_id = i.company_id
           ), '[]'::json) as line_items
      from invoices i
      left join vendors v on v.id = i.vendor_id and v.company_id = i.company_id
      left join customers c on c.id = i.customer_id and c.company_id = i.company_id
     where i.id = ${invoiceId} and i.company_id = ${companyId}`;
  const r = rows[0];
  if (!r) throw new Error("invoice not found");
  const inv: InvoiceContext = {
    ...(r as any),
    vendor: r.vendor_name ? { name: r.vendor_name } : null,
    customer: r.customer_name ? { name: r.customer_name } : null,
    lineItems: r.line_items ?? [],
  };
  return summariseInvoice(inv);
}
