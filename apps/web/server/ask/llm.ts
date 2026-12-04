/**
 * LLM side of the Ask assistant + invoice summaries — port of genai-service
 * app/llm.py. With no LLM_API_KEY every function returns the same templated /
 * keyword-routed answer the Python service gave offline.
 */
import { chatText, chatTool, llmConfigured, type ToolDef } from "../llm";
import { todayIso } from "./queryBuilder";

/** ₹ amounts the way the Python service printed them: f"{x:,.0f}" (exact halves round to even). */
export const fmt0 = (x: number) => {
  const r = Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x);
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(r);
};

const QUERY_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "query_invoices",
    description: "Query the invoice database. Only whitelisted tables/fields.",
    parameters: {
      type: "object",
      properties: {
        table: { type: "string", enum: ["invoices", "vendors", "customers"] },
        fields: {
          type: "array",
          items: { type: "string" },
          description:
            "optional column subset. invoices: id, invoice_number, vendor_id, customer_id, direction, invoice_date, " +
            "due_date, amount, tax_amount, department, approval_status, payment_status, source. vendors: id, name, " +
            "tax_id, payment_terms_days. customers: id, name, tax_id, payment_terms_days, credit_limit.",
        },
        where: {
          type: "object",
          description:
            "Hasura-style bool_exp on the whitelisted columns, ops _eq _neq _gt _gte _lt _lte _in _like _ilike. " +
            "payment_status is only ever 'paid' or 'unpaid' (never 'overdue' — that's derived, not stored); " +
            "approval_status is 'pending' | 'approved' | 'rejected'; direction is 'payable' (a vendor bills us) " +
            "or 'receivable' (we bill a customer). amount is pre-tax; tax_amount is the GST on top. To filter " +
            "invoices by party name use vendor_name / customer_name (e.g. {\"vendor_name\":{\"_ilike\":\"%globex%\"}}) " +
            "— never guess a vendor_id/customer_id. For 'overdue' invoices, filter payment_status _neq 'paid' " +
            "AND due_date _lt today's date (YYYY-MM-DD), e.g. " +
            '{"payment_status":{"_neq":"paid"},"due_date":{"_lt":"2026-01-01"}}',
        },
        order_by: { type: "object", description: 'one column, e.g. {"due_date":"asc"}' },
        limit: { type: "integer" },
        include: {
          type: "array",
          items: { type: "string", enum: ["vendor", "customer"] },
          description: "invoices only: attach the vendor / customer {id, name}",
        },
      },
      required: ["table"],
    },
  },
};

/** LLM picks the whitelisted query. null = the model declined (greeting /
 * off-topic) — only meaningful when llmConfigured(). Throws on LLM error. */
export async function planQuery(question: string): Promise<Record<string, any> | null> {
  if (!llmConfigured()) return null;
  return chatTool({
    messages: [
      {
        role: "system",
        content:
          `Today's date is ${todayIso()}. All amounts are in Indian Rupees. If the question is about ` +
          "invoices, vendors, customers, payments, or predictions, call query_invoices " +
          "with the best filter. If it's a greeting or unrelated to that data " +
          "(e.g. 'hi', 'thanks', small talk), do not call the function.",
      },
      { role: "user", content: question },
    ],
    tools: [QUERY_TOOL],
    toolChoice: "auto",
    temperature: 0,
    timeoutMs: 20_000,
  });
}

export function offlineSummary(rows: Record<string, any>[], what: string): string {
  const n = rows.length;
  if (n === 0) return `No records match that (${what}).`;
  const amounts = rows.filter((r) => r.amount !== undefined && r.amount !== null).map((r) => Number(r.amount));
  const bits = [`${n} record(s) for: ${what}.`];
  if (amounts.length) {
    bits.push(`They total ₹${fmt0(amounts.reduce((a, b) => a + b, 0))}; largest ₹${fmt0(Math.max(...amounts))}.`);
  }
  return bits.join(" ");
}

/** Ambiguous question -> route. Biased to 'structured' (a wrong structured
 * query is easy to catch; a wrong text-match guess presented as fact is not). */
export async function classifyRoute(question: string): Promise<"structured" | "semantic" | "both"> {
  if (!llmConfigured()) return "structured";
  try {
    const out = (
      await chatText({
        messages: [
          {
            role: "system",
            content:
              "Reply with exactly one word: structured, semantic, or both. " +
              "'structured' = totals, counts, filters, aggregations (exact answers from a database). " +
              "'semantic' = free-text search, 'invoices that mention X', 'similar to this one'. " +
              "'both' = needs a computed figure AND a text match. When unsure, reply structured.",
          },
          { role: "user", content: question },
        ],
        temperature: 0,
        timeoutMs: 10_000,
      })
    ).toLowerCase();
    return out === "semantic" || out === "both" || out === "structured" ? out : "structured";
  } catch {
    return "structured";
  }
}

export interface StructuredResult {
  rows: Record<string, any>[];
  invoice_ids: string[];
  table: string | null;
  what: string;
}

export interface TextMatch {
  invoice_id: string;
  chunk_text: string;
  similarity: number;
}

function offlineSynthesis(structured: StructuredResult | null, semantic: TextMatch[] | null): string {
  const out: string[] = [];
  if (structured) out.push(offlineSummary(structured.rows, structured.what));
  if (semantic?.length) {
    const names = semantic.slice(0, 5).map((r) => r.chunk_text.split("\n", 1)[0].replace("Invoice ", "").trim());
    out.push("Most similar: " + names.join(", ") + ".");
  }
  return out.length ? out.join(" ") : "No matching invoices.";
}

/** Merge the structured rows and the text-search matches into one answer. */
export async function synthesize(
  question: string,
  structured: StructuredResult | null,
  semantic: TextMatch[] | null,
): Promise<string> {
  if (!structured && !semantic?.length) return "No matching invoices.";
  if (!llmConfigured()) return offlineSynthesis(structured, semantic);
  const parts: string[] = [];
  if (structured) {
    parts.push(
      `Structured result (${structured.what}, ${structured.rows.length} rows):\n${JSON.stringify(structured.rows.slice(0, 25))}`,
    );
  }
  if (semantic?.length) {
    parts.push(
      "Invoices whose text matches the question's search terms:\n" +
        semantic.map((r) => `- ${r.chunk_text} (match ${r.similarity.toFixed(2)})`).join("\n"),
    );
  }
  try {
    return await chatText({
      messages: [
        {
          role: "system",
          content:
            "Answer the finance user using ONLY the data provided. Cite invoice " +
            "numbers. If a structured total and the text matches disagree, trust the structured total. " +
            "2–5 plain sentences; do not invent figures. All amounts are in Indian Rupees — write them with " +
            "the ₹ symbol, never $.",
        },
        { role: "user", content: `Question: ${question}\n\n${parts.join("\n\n")}` },
      ],
      temperature: 0.2,
      timeoutMs: 25_000,
    });
  } catch (e) {
    console.error("ask: LLM synthesis failed, using templated answer", e);
    return offlineSynthesis(structured, semantic);
  }
}

// ---- invoice summary ---------------------------------------------------------

export interface InvoiceContext {
  invoice_number?: string | null;
  direction?: string | null;
  amount?: string | number | null;
  tax_amount?: string | number | null;
  department?: string | null;
  invoice_date?: string | null;
  due_date?: string | null;
  approval_status?: string | null;
  payment_status?: string | null;
  description?: string | null;
  extracted_text?: string | null;
  vendor?: { name: string } | null;
  customer?: { name: string } | null;
  lineItems?: { description?: string | null; quantity?: string | number | null }[];
}

export function invoiceFacts(inv: InvoiceContext): string {
  const party = inv.vendor || inv.customer || null;
  const partyLabel = inv.vendor ? "vendor" : "customer";
  const items =
    (inv.lineItems ?? [])
      .filter((x) => x.description)
      .map((x) => `${x.description} x${x.quantity ?? ""}`)
      .join("; ") || "none listed";
  let facts =
    `Invoice ${inv.invoice_number ?? ""} (${inv.direction ?? "payable"}), ` +
    `${partyLabel} ${party?.name ?? "unknown"}, department ${inv.department ?? ""}, ` +
    `₹${fmt0(Number(inv.amount) || 0)} + ₹${fmt0(Number(inv.tax_amount) || 0)} tax, ` +
    `invoiced ${inv.invoice_date ?? ""}, due ${inv.due_date ?? ""}, ` +
    `status ${inv.approval_status ?? ""}/${inv.payment_status ?? ""}. ` +
    `Line items: ${items}.`;
  if (inv.description?.trim()) facts += ` Description: ${inv.description.trim()}.`;
  const extracted = (inv.extracted_text ?? "").trim();
  // The invoice's own document text — what it's actually *for* lives here.
  if (extracted) facts += `\n\nDocument text:\n${extracted.slice(0, 12000)}`;
  return facts;
}

export function offlineInvoiceSummary(inv: InvoiceContext): string {
  const party = inv.vendor || inv.customer || null;
  const verb = inv.direction === "receivable" ? "owed to" : "billed by";
  return (
    `₹${fmt0((Number(inv.amount) || 0) + (Number(inv.tax_amount) || 0))} ` +
    `${verb} ${party?.name ?? "unknown"} for ${inv.department ?? "this department"}, ` +
    `due ${inv.due_date ?? "unknown date"}.`
  );
}

/** 2-4 plain sentences on what this invoice is for. */
export async function summariseInvoice(inv: InvoiceContext): Promise<string> {
  if (!llmConfigured()) return offlineInvoiceSummary(inv);
  try {
    return await chatText({
      messages: [
        {
          role: "system",
          content:
            "Write 2-4 plain sentences for a finance user summarising " +
            "what this invoice is for and the amount. If a 'Document text' section is given, that is " +
            "the invoice's own OCR'd text — base what the invoice is actually for on it (products/" +
            "services, terms, notable line items or notes), not on the department field. Only fall " +
            "back to inferring from department/line items when no document text is given, and don't " +
            "invent a product/service if line items say 'none listed' and there's no document text. " +
            "Amounts are in Indian Rupees — use ₹, not $.",
        },
        { role: "user", content: invoiceFacts(inv) },
      ],
      temperature: 0.2,
      timeoutMs: 25_000,
    });
  } catch (e) {
    console.error("summarizeInvoice: LLM failed, using templated summary", e);
    return offlineInvoiceSummary(inv);
  }
}
