/**
 * Per-prediction explanations — port of services/ml-service/app/explain.py.
 * Contributions are exact TreeSHAP values (margin / log-odds space), same as
 * shap.TreeExplainer(model).shap_values(x) in the Python service.
 */
import type { Booster } from "./booster";
import { round } from "./features";

export interface ExplanationItem {
  feature: string;
  label: string;
  value: number;
  contribution: number;
  direction: "increases" | "decreases";
}

const LABELS: Record<string, string> = {
  // delay model
  vendor_ontime_rate: "Vendor's on-time payment history",
  amount_log: "Invoice amount",
  approval_chain_length: "Number of approvals required",
  day_of_month: "Day of month invoiced",
  tax_fraction: "Tax as a share of amount",
  po_matched: "Matched to a purchase order",
  is_receivable: "Receivable (owed to us) vs payable",
  // duplicate model
  amount_rel_gap: "Amount difference between the two invoices",
  amount_exact: "Exact amount match",
  tax_rel_gap: "Tax amount difference",
  day_gap: "Days between the two invoice dates",
  same_month: "Same calendar month",
  num_ratio: "Invoice number similarity",
  num_partial: "Invoice number substring match",
  num_token_sort: "Invoice number similarity (reordered)",
  num_len_diff: "Invoice number length difference",
  num_exact: "Identical invoice number",
  same_po: "Same purchase order",
  both_have_po: "Both invoices reference a PO",
  dept_match: "Same department",
};

export function featureLabel(name: string): string {
  if (name in LABELS) return LABELS[name];
  if (name.startsWith("dept_")) return `Department (${name.slice("dept_".length)})`;
  return name;
}

/** Top `topN` features by |contribution| (stable order on ties, like Python's
 * sorted), skipping near-zero contributors, values/contributions rounded to 4 dp. */
export function explanationFromShap(
  contribs: number[],
  x: number[],
  featureNames: string[],
  topN = 5,
): ExplanationItem[] {
  const pairs = featureNames.map((name, i) => ({ name, i, c: contribs[i] }));
  pairs.sort((a, b) => Math.abs(b.c) - Math.abs(a.c));
  const out: ExplanationItem[] = [];
  for (const { name, i, c } of pairs.slice(0, topN)) {
    if (Math.abs(c) < 1e-6) continue;
    out.push({
      feature: name,
      label: featureLabel(name),
      value: round(x[i], 4),
      contribution: round(c, 4),
      direction: c > 0 ? "increases" : "decreases",
    });
  }
  return out;
}

export function featureContributions(model: Booster, x: number[], featureNames: string[], topN = 5) {
  return explanationFromShap(model.shap(x), x, featureNames, topN);
}
