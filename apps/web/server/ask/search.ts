/**
 * Text search over invoices — replaces genai-service's pgvector semantic
 * search (no embedding model in the serverless build). "Which invoices mention
 * a late-delivery penalty" becomes: pull the content words out of the question,
 * crude-stem them, and score each of the company's invoices by how many of those
 * words appear (ILIKE) in its number, description, OCR'd document text, line
 * items, department and vendor/customer name.
 */
import { sql } from "../db";
import { SEMANTIC_HINTS } from "./hints";
import type { TextMatch } from "./llm";

// Words that carry no search meaning here — question scaffolding plus nouns
// that are on (or about) every invoice.
const STOP = new Set(
  (
    "a an the and or of to in on at by for from with about into over under as is are was were be been being " +
    "it its this that these those there their them they we our us you your i me my which what who whom whose " +
    "when where why how any all some each every no not do does did have has had can could would should will " +
    "shall may might must please show list find give get tell me see look search display fetch return " +
    "invoice invoices bill bills vendor vendors supplier suppliers customer customers document documents doc docs " +
    "mention mentions mentioned mentioning mentioning similar like related relating regarding containing contain " +
    "contains include includes including talk talks talking say says said refer refers referring word words " +
    "text kind sort type same one ones thing things something anything"
  ).split(/\s+/),
);

/** Content words of the question, crude-stemmed so "penalties" finds "penalty". */
export function searchTerms(question: string): string[] {
  let q = question.toLowerCase();
  for (const h of SEMANTIC_HINTS) q = q.split(h).join(" ");
  const out: string[] = [];
  for (const tok of q.match(/[\p{L}\p{N}][\p{L}\p{N}/._-]*/gu) ?? []) {
    // invoice-number-like tokens (have a digit) stay whole; words split on punctuation
    const parts = /\d/.test(tok) ? [tok.replace(/[._-]+$/, "")] : tok.split(/[/._-]+/);
    for (let w of parts) {
      if (w.length < 3 || STOP.has(w)) continue;
      if (!/\d/.test(w) && w.length > 4) w = w.replace(/ies$/, "").replace(/(?<!s)s$/, "");
      if (!out.includes(w)) out.push(w);
    }
  }
  return out.slice(0, 8);
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);

/** Only invoices matching at least this share of the search terms count — the
 * analogue of the vector search's similarity floor. */
export const MIN_SIMILARITY = 0.5;

function snippet(text: string | null, terms: string[]): string | null {
  if (!text) return null;
  const low = text.toLowerCase();
  for (const t of terms) {
    const i = low.indexOf(t);
    if (i >= 0) {
      const a = Math.max(0, i - 80);
      const b = Math.min(text.length, i + t.length + 80);
      return `${a > 0 ? "…" : ""}${text.slice(a, b).replace(/\s+/g, " ").trim()}${b < text.length ? "…" : ""}`;
    }
  }
  return null;
}

/** Port of chunking._summary_chunk — the first line is what the offline answer cites. */
function summaryChunk(r: Record<string, any>): string {
  const parts = [
    `Invoice ${r.invoice_number ?? ""} from ${r.party ?? "unknown party"}`,
    `Amount: ${r.amount ?? ""} (tax: ${r.tax_amount ?? ""})`,
    `Department: ${r.department ?? ""}`,
    `Dates: invoiced ${r.invoice_date ?? ""}, due ${r.due_date ?? ""}`,
    `Status: ${r.approval_status ?? ""}, ${r.payment_status ?? ""}`,
    `Line items: ${r.items || "none listed"}`,
  ];
  if (r.description) parts.push(`Description: ${r.description}`);
  return parts.join("\n");
}

/** -> top_k best-matching invoices (each at most once), or [] when the question
 * has no usable search words or nothing matches well enough. Throws on DB error. */
export async function textSearch(question: string, companyId: string, topK = 5): Promise<TextMatch[]> {
  const terms = searchTerms(question);
  if (!terms.length) return [];
  const minHits = Math.max(1, Math.ceil(terms.length * MIN_SIMILARITY));
  const params: unknown[] = [companyId];
  const hit = terms.map((t) => {
    params.push(`%${likeEscape(t)}%`);
    return `(case when d.doc ilike $${params.length} then 1 else 0 end)`;
  });
  params.push(minHits, topK);
  const rows = await sql.unsafe(
    `with d as (
       select i.id, i.invoice_number, i.amount, i.tax_amount, i.department, i.invoice_date, i.due_date,
              i.approval_status, i.payment_status, i.description, i.extracted_text,
              coalesce(v.name, c.name) as party, li.items,
              concat_ws(' ', i.invoice_number, i.description, i.extracted_text, i.department,
                        v.name, c.name, li.items) as doc
         from invoices i
         left join vendors v on v.id = i.vendor_id and v.company_id = i.company_id
         left join customers c on c.id = i.customer_id and c.company_id = i.company_id
         left join lateral (
           select string_agg(x.description, '; ') as items
             from invoice_line_items x
            where x.invoice_id = i.id and x.company_id = i.company_id
         ) li on true
        where i.company_id = $1
     ), s as (
       select d.*, (${hit.join(" + ")}) as hits from d
     )
     select id, invoice_number, amount, tax_amount, department, invoice_date, due_date, approval_status,
            payment_status, description, extracted_text, party, items, hits
       from s
      where hits >= $${params.length - 1}
      order by hits desc, invoice_date desc
      limit $${params.length}`,
    params as any[],
  );
  return rows.map((r: any) => {
    const snip = snippet(r.extracted_text, terms) ?? snippet(r.description, terms);
    return {
      invoice_id: r.id,
      chunk_text: summaryChunk(r) + (snip ? `\nMatched text: ${snip}` : ""),
      similarity: Number(r.hits) / terms.length,
    };
  });
}
