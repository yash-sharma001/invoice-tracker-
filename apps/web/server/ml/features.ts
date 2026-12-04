/**
 * Feature engineering — line-for-line ports of
 *   services/ml-service/app/features.py      (delay model)
 *   services/ml-service/app/dup_features.py  (duplicate model)
 */
import { partialRatio, ratio, tokenSortRatio } from "./fuzz";

/** packages/shared-types DEPARTMENTS — order matters (one-hot columns). */
export const DEPARTMENTS = ["Procurement", "IT", "Facilities", "Marketing", "Logistics", "HR"] as const;

export const DELAY_FEATURE_NAMES: string[] = [
  "vendor_ontime_rate",
  "amount_log",
  "approval_chain_length",
  "day_of_month",
  "tax_fraction",
  "po_matched",
  "is_receivable",
  ...DEPARTMENTS.map((d) => `dept_${d}`),
];

export const DUP_FEATURE_NAMES: string[] = [
  "amount_rel_gap",
  "amount_exact",
  "tax_rel_gap",
  "day_gap",
  "same_month",
  "num_ratio",
  "num_partial",
  "num_token_sort",
  "num_len_diff",
  "num_exact",
  "same_po",
  "both_have_po",
  "dept_match",
];

export type Num = number | string | null | undefined;
export type Features = Record<string, number>;

/** Python float(x or 0) for numeric DB values (numeric comes back as a string). */
export const toNum = (v: Num): number => (v === null || v === undefined || v === "" ? 0 : Number(v));

/** Python round(x, nd): toFixed rounds the exact binary value, which is what
 * CPython does too (exact decimal ties can't occur at 4 dp for doubles). */
export const round = (x: number, nd: number): number => Number(x.toFixed(nd));

/** Python round(x) -> int (banker's rounding on exact .5). */
export function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : r;
}

/** date.fromisoformat(str(v)[:10]) as days since epoch. */
export function dayNumber(v: string | Date): number {
  const s = v instanceof Date ? v.toISOString() : String(v);
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  if (Number.isNaN(t)) throw new Error(`invalid date: ${s}`);
  return t / 86_400_000;
}

const ymd = (v: string | Date) => {
  const s = v instanceof Date ? v.toISOString() : String(v);
  return s.slice(0, 10).split("-").map(Number);
};

// ---- delay ------------------------------------------------------------------

export interface PaidHistoryRow {
  due_date: string | null;
  paid_at: string | null;
}

/** Fraction of a party's prior *paid* invoices settled on or before due date.
 * Unknown party -> 0.7 prior. */
export function vendorOntimeRate(paidHistory: PaidHistoryRow[]): number {
  const settled = paidHistory.filter((h) => h.paid_at && h.due_date);
  if (!settled.length) return 0.7;
  const onTime = settled.filter((h) => dayNumber(h.paid_at!) <= dayNumber(h.due_date!)).length;
  return onTime / settled.length;
}

export function assembleFeatures(p: {
  vendorOntimeRate: number;
  amount: number;
  department: string;
  approvalChainLength: number;
  invoiceDayOfMonth: number;
  taxAmount: number;
  poMatched: boolean;
  isReceivable: boolean;
}): Features {
  const feats: Features = {
    vendor_ontime_rate: Math.max(0, Math.min(1, p.vendorOntimeRate)),
    amount_log: Math.log1p(Math.max(0, p.amount)),
    approval_chain_length: p.approvalChainLength,
    day_of_month: p.invoiceDayOfMonth,
    tax_fraction: p.amount ? p.taxAmount / p.amount : 0,
    po_matched: p.poMatched ? 1 : 0,
    is_receivable: p.isReceivable ? 1 : 0,
  };
  for (const d of DEPARTMENTS) feats[`dept_${d}`] = p.department === d ? 1 : 0;
  return feats;
}

export interface DelayInvoice {
  amount: Num;
  tax_amount?: Num;
  department?: string | null;
  invoice_date: string | Date;
  po_id?: string | null;
  direction?: string | null;
  approval_chain_length?: number | null;
}

/** app/delay.py predict_delay's feature step. */
export function delayFeatures(inv: DelayInvoice, paidHistory: PaidHistoryRow[]): Features {
  return assembleFeatures({
    vendorOntimeRate: vendorOntimeRate(paidHistory),
    amount: toNum(inv.amount),
    department: String(inv.department || ""),
    approvalChainLength: Math.trunc(Number(inv.approval_chain_length || 0)),
    invoiceDayOfMonth: ymd(inv.invoice_date)[2],
    taxAmount: toNum(inv.tax_amount),
    poMatched: Boolean(inv.po_id),
    isReceivable: String(inv.direction || "payable") === "receivable",
  });
}

// ---- duplicates -------------------------------------------------------------

export interface DupInvoice {
  id?: string | null;
  invoice_number?: string | null;
  amount: Num;
  tax_amount?: Num;
  po_id?: string | null;
  invoice_date: string | Date;
  department?: string | null;
}

function relGap(a: number, b: number): number {
  const hi = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) / hi;
}

/** Python round(x, 2) == round(y, 2) for money values. */
const sameCents = (a: number, b: number) => round(a, 2) === round(b, 2);

export function pairFeatures(cand: DupInvoice, other: DupInvoice): Features {
  const amtC = toNum(cand.amount);
  const amtO = toNum(other.amount);
  const taxC = toNum(cand.tax_amount);
  const taxO = toNum(other.tax_amount);
  const [yc, mc] = ymd(cand.invoice_date);
  const [yo, mo] = ymd(other.invoice_date);
  const numC = String(cand.invoice_number ?? "");
  const numO = String(other.invoice_number ?? "");
  const poC = cand.po_id;
  const poO = other.po_id;
  const depC = String(cand.department ?? "");
  const depO = String(other.department ?? "");
  const cpLen = (s: string) => Array.from(s).length;

  return {
    amount_rel_gap: relGap(amtC, amtO),
    amount_exact: sameCents(amtC, amtO) ? 1 : 0,
    tax_rel_gap: relGap(taxC, taxO),
    day_gap: Math.abs(dayNumber(cand.invoice_date) - dayNumber(other.invoice_date)),
    same_month: yc === yo && mc === mo ? 1 : 0,
    num_ratio: ratio(numC, numO) / 100,
    num_partial: partialRatio(numC, numO) / 100,
    num_token_sort: tokenSortRatio(numC, numO) / 100,
    num_len_diff: Math.abs(cpLen(numC) - cpLen(numO)),
    num_exact: numC && numC === numO ? 1 : 0,
    same_po: poC && poC === poO ? 1 : 0,
    both_have_po: poC && poO ? 1 : 0,
    dept_match: depC && depC === depO ? 1 : 0,
  };
}

export const vectorOf = (feats: Features, names: string[]): number[] => names.map((n) => feats[n] ?? 0);
