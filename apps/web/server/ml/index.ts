/**
 * In-process replacement for services/ml-service (duplicate detection + delay
 * prediction), on the app's own Postgres. Replaces server/clients/mlService.ts
 * and the Hasura event trigger that POSTed /score on invoice insert/update:
 * call scoreInvoice() after writing an invoice.
 *
 * Every query filters by company_id explicitly.
 * Drift checks / retraining / per-company models were dropped: every company
 * is scored with the shared bootstrap models in ./models/*.json.
 */
import { sql } from "../db";
import type { DupInvoice, PaidHistoryRow } from "./features";
import {
  detectDuplicate,
  modelStatus as modelStatusImpl,
  predictDelay,
  type DelayPrediction,
  type DuplicateMatch,
} from "./scoring";

export type { DelayPrediction, DuplicateMatch } from "./scoring";
export type { ExplanationItem } from "./explain";
export { detectDuplicate, predictDelay } from "./scoring";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Direction = "payable" | "receivable";

interface InvoiceRow extends DupInvoice {
  id: string;
  company_id: string;
  direction: string | null;
  vendor_id: string | null;
  customer_id: string | null;
  payment_status: string | null;
}

/** (direction, party_id) — vendor for payables, customer for receivables. */
function party(inv: { direction?: string | null; vendor_id?: string | null; customer_id?: string | null }) {
  const direction: Direction = inv.direction === "receivable" ? "receivable" : "payable";
  const partyId = (direction === "receivable" ? inv.customer_id : inv.vendor_id) ?? null;
  return { direction, partyId };
}

const partyCol = (direction: Direction) => (direction === "receivable" ? "customer_id" : "vendor_id");

/** app/hasura.py fetch_context: the party's other invoices (duplicate
 * candidates) + the party's paid invoices with their first payment date. */
async function fetchContext(
  partyId: string | null,
  selfId: string | null,
  companyId: string,
  direction: Direction,
): Promise<{ siblings: DupInvoice[]; paidHistory: PaidHistoryRow[] }> {
  if (!partyId) return { siblings: [], paidHistory: [] };
  const col = sql(partyCol(direction));
  const [siblings, paid] = await Promise.all([
    sql<DupInvoice[]>`
      SELECT id, invoice_number, amount, tax_amount, po_id, invoice_date, department
      FROM invoices
      WHERE company_id = ${companyId} AND ${col} = ${partyId}
        AND (${selfId}::uuid IS NULL OR id <> ${selfId}::uuid)`,
    sql<PaidHistoryRow[]>`
      SELECT i.due_date,
             (SELECT min(p.paid_at) FROM payments p
               WHERE p.invoice_id = i.id AND p.company_id = ${companyId}) AS paid_at
      FROM invoices i
      WHERE i.company_id = ${companyId} AND i.${col} = ${partyId} AND i.payment_status = 'paid'`,
  ]);
  return { siblings: [...siblings], paidHistory: [...paid] };
}

/** app/hasura.py fetch_open_invoices: the party's still-unpaid invoices. */
async function fetchOpenInvoices(partyId: string, companyId: string, direction: Direction) {
  const col = sql(partyCol(direction));
  return sql<{ id: string; amount: string; tax_amount: string | null; department: string; invoice_date: string; po_id: string | null }[]>`
    SELECT id, amount, tax_amount, department, invoice_date, po_id
    FROM invoices
    WHERE company_id = ${companyId} AND ${col} = ${partyId} AND payment_status <> 'paid'`;
}

/** app/db.py write_duplicate_flag: clear any *unreviewed* flag, then write a
 * fresh one if matched. A human-reviewed flag is kept as-is (with the unique
 * index on invoice_id there can only be one row, and the review wins). */
async function writeDuplicateFlag(invoiceId: string, companyId: string, match: DuplicateMatch | null) {
  await sql.begin(async (tx) => {
    await tx`
      DELETE FROM duplicate_flags
      WHERE invoice_id = ${invoiceId} AND company_id = ${companyId} AND reviewed_status = 'unreviewed'`;
    if (match) {
      await tx`
        INSERT INTO duplicate_flags
          (invoice_id, matched_invoice_id, confidence_score, method, reviewed_status, reason, explanation, company_id)
        VALUES (${invoiceId}, ${match.matched_invoice_id}, ${match.confidence_score}, ${match.method},
                'unreviewed', ${match.reason}, ${sql.json(match.explanation ?? [])}, ${companyId})
        ON CONFLICT (invoice_id) DO NOTHING`;
    }
  });
}

/** app/db.py write_delay_prediction (delete + insert) as one upsert. */
async function writeDelayPrediction(invoiceId: string, companyId: string, p: DelayPrediction) {
  await sql`
    INSERT INTO delay_predictions
      (invoice_id, delay_probability, predicted_delay_days, model_version, explanation, company_id)
    VALUES (${invoiceId}, ${p.delay_probability}, ${p.predicted_delay_days}, ${p.model_version},
            ${sql.json(p.explanation ?? [])}, ${companyId})
    ON CONFLICT (invoice_id) DO UPDATE SET
      delay_probability = EXCLUDED.delay_probability,
      predicted_delay_days = EXCLUDED.predicted_delay_days,
      model_version = EXCLUDED.model_version,
      explanation = EXCLUDED.explanation,
      company_id = EXCLUDED.company_id,
      created_at = now()`;
}

export interface ScoreResult {
  invoice_id: string;
  duplicate: DuplicateMatch | null;
  delay_prediction: DelayPrediction | null;
  rescored_open_invoices: string[];
}

/**
 * What POST /score did on every invoice INSERT/UPDATE: duplicate check (both
 * directions), delay prediction (receivables only), results written to
 * duplicate_flags / delay_predictions. Pass `paymentStatusChanged: true` when
 * the update flipped payment_status — the customer's on-time rate moved, so
 * their other open invoices are re-scored too.
 * Returns null if the invoice doesn't exist in this company.
 */
export async function scoreInvoice(
  invoiceId: string,
  companyId: string,
  opts: { paymentStatusChanged?: boolean } = {},
): Promise<ScoreResult | null> {
  if (!UUID_RE.test(invoiceId) || !UUID_RE.test(companyId)) return null;
  const [inv] = await sql<InvoiceRow[]>`
    SELECT id, company_id, direction, vendor_id, customer_id, invoice_number, amount, tax_amount,
           po_id, invoice_date, department, payment_status
    FROM invoices WHERE id = ${invoiceId} AND company_id = ${companyId}`;
  if (!inv) return null;

  const { direction, partyId } = party(inv);
  const { siblings, paidHistory } = await fetchContext(partyId, inv.id, companyId, direction);
  const match = detectDuplicate(inv, siblings);
  await writeDuplicateFlag(inv.id, companyId, match);

  // Delay risk is a receivables concern (will the customer pay us late?).
  let prediction: DelayPrediction | null = null;
  const rescored: string[] = [];
  if (direction === "receivable") {
    prediction = predictDelay(inv, paidHistory);
    await writeDelayPrediction(inv.id, companyId, prediction);

    if (opts.paymentStatusChanged && partyId) {
      for (const other of await fetchOpenInvoices(partyId, companyId, direction)) {
        if (other.id === inv.id) continue;
        // ml-service passed these rows without `direction` (so is_receivable=0);
        // they are receivables, so score them as such — matches a fresh /score.
        await writeDelayPrediction(other.id, companyId, predictDelay({ ...other, direction }, paidHistory));
        rescored.push(other.id);
      }
    }
  }
  return { invoice_id: inv.id, duplicate: match, delay_prediction: prediction, rescored_open_invoices: rescored };
}

/** Batch read, keyed by invoice id — rows as mapDelayPrediction reads them. */
export async function getDelayPredictions(companyId: string, invoiceIds: string[]): Promise<Record<string, any>> {
  const ids = Array.from(new Set(invoiceIds.filter((i) => UUID_RE.test(i))));
  if (!ids.length) return {};
  const rows = await sql`
    SELECT invoice_id, delay_probability, predicted_delay_days, model_version, explanation
    FROM delay_predictions WHERE company_id = ${companyId} AND invoice_id IN ${sql(ids)}`;
  return Object.fromEntries(rows.map((r) => [String(r.invoice_id), { ...r }]));
}

/** Batch read, keyed by invoice id — rows as mapDuplicateFlag reads them. */
export async function getDuplicateFlags(companyId: string, invoiceIds: string[]): Promise<Record<string, any>> {
  const ids = Array.from(new Set(invoiceIds.filter((i) => UUID_RE.test(i))));
  if (!ids.length) return {};
  const rows = await sql`
    SELECT invoice_id, matched_invoice_id, confidence_score, method, reviewed_status, reason, explanation
    FROM duplicate_flags WHERE company_id = ${companyId} AND invoice_id IN ${sql(ids)}`;
  return Object.fromEntries(rows.map((r) => [String(r.invoice_id), { ...r }]));
}

/** POST /duplicate-flags/review — sets reviewed_status (e.g.
 * 'confirmed_duplicate' | 'false_positive') on this invoice's flag. */
export async function reviewDuplicateFlag(companyId: string, invoiceId: string, status: string): Promise<void> {
  if (!invoiceId || !companyId || !status) throw new Error("invoiceId, companyId and status are required");
  await sql`
    UPDATE duplicate_flags SET reviewed_status = ${status}
    WHERE invoice_id = ${invoiceId} AND company_id = ${companyId}`;
}

/** GET /models — { duplicate, delay } in the shape mapMlModel reads. */
export function modelStatus() {
  return modelStatusImpl();
}

export interface CheckDuplicateInput {
  direction?: string | null;
  vendorId?: string | null;
  customerId?: string | null;
  invoiceNumber?: string | null;
  amount: number | string;
  taxAmount?: number | string | null;
  poId?: string | null;
  invoiceDate: string;
  department?: string | null;
}

/** POST /check-duplicate (Hasura action checkDuplicateSync): synchronous
 * duplicate check for a not-yet-saved invoice. No writes. */
export async function checkDuplicate(companyId: string, invoice: CheckDuplicateInput) {
  const cand: InvoiceRow = {
    id: null as unknown as string,
    company_id: companyId,
    direction: invoice.direction || "payable",
    vendor_id: invoice.vendorId ?? null,
    customer_id: invoice.customerId ?? null,
    invoice_number: invoice.invoiceNumber ?? null,
    amount: invoice.amount,
    tax_amount: invoice.taxAmount || 0,
    po_id: invoice.poId ?? null,
    invoice_date: invoice.invoiceDate,
    department: invoice.department ?? null,
    payment_status: null,
  };
  const { direction, partyId } = party(cand);
  const { siblings } = await fetchContext(partyId, null, companyId, direction);
  const match = detectDuplicate(cand, siblings);
  return {
    isDuplicate: Boolean(match),
    matchedInvoiceId: match?.matched_invoice_id ?? null,
    confidenceScore: match?.confidence_score ?? null,
    method: match?.method ?? null,
    reason: match ? match.reason : "no matching invoice for this vendor",
    explanation: match?.explanation ?? [],
  };
}
