/**
 * Pure scoring (no DB): ports of app/delay.py predict_delay / model_info and
 * app/duplicates.py detect / model_info. Model JSON is imported (bundled with
 * the serverless function) and parsed into Boosters once per instance.
 */
import delayJson from "./models/delay.json";
import duplicateJson from "./models/duplicate.json";
import { Booster, type ExportedBooster } from "./booster";
import { featureContributions, type ExplanationItem } from "./explain";
import {
  DELAY_FEATURE_NAMES,
  DUP_FEATURE_NAMES,
  delayFeatures,
  pairFeatures,
  round,
  roundHalfEven,
  vectorOf,
  type DelayInvoice,
  type DupInvoice,
  type Features,
  type PaidHistoryRow,
} from "./features";

interface ModelMeta {
  model: string;
  version: string;
  trained_at: string | null;
  n_rows: number | null;
  metrics: Record<string, number>;
  feature_names: string[];
  threshold?: number;
}

interface LoadedDelay extends ModelMeta {
  clf: Booster;
  reg: Booster;
}
interface LoadedDuplicate extends ModelMeta {
  clf: Booster;
  threshold: number;
}

let delayModel: LoadedDelay | undefined;
let duplicateModel: LoadedDuplicate | undefined;

function checkNames(got: string[], want: string[], which: string) {
  if (got.length !== want.length || got.some((n, i) => n !== want[i])) {
    throw new Error(`${which} model feature_names do not match the TypeScript feature pipeline`);
  }
}

export function loadDelayModel(): LoadedDelay {
  if (!delayModel) {
    const raw = delayJson as unknown as ModelMeta & { clf: ExportedBooster; reg: ExportedBooster };
    checkNames(raw.feature_names, DELAY_FEATURE_NAMES, "delay");
    delayModel = { ...raw, clf: new Booster(raw.clf), reg: new Booster(raw.reg) };
  }
  return delayModel;
}

export function loadDuplicateModel(): LoadedDuplicate {
  if (!duplicateModel) {
    const raw = duplicateJson as unknown as ModelMeta & { clf: ExportedBooster; threshold: number };
    checkNames(raw.feature_names, DUP_FEATURE_NAMES, "duplicate");
    duplicateModel = { ...raw, threshold: Number(raw.threshold ?? 0.5), clf: new Booster(raw.clf) };
  }
  return duplicateModel;
}

// ---- delay ------------------------------------------------------------------

export interface DelayPrediction {
  delay_probability: number;
  predicted_delay_days: number;
  model_version: string;
  explanation: ExplanationItem[];
}

export function predictFromFeatures(feats: Features): DelayPrediction {
  const m = loadDelayModel();
  const x = vectorOf(feats, m.feature_names);
  const prob = m.clf.predict(x);
  const days = Math.max(0, roundHalfEven(m.reg.predict(x)));
  return {
    delay_probability: round(prob, 4),
    predicted_delay_days: days,
    model_version: m.version,
    explanation: featureContributions(m.clf, x, m.feature_names),
  };
}

/** `invoice` keys: amount, tax_amount, department, invoice_date, po_id,
 * direction, approval_chain_length (optional). */
export function predictDelay(invoice: DelayInvoice, paidHistory: PaidHistoryRow[]): DelayPrediction {
  return predictFromFeatures(delayFeatures(invoice, paidHistory));
}

// ---- duplicates -------------------------------------------------------------

/** A re-entered invoice lands days apart, not months. */
export const MAX_DAY_GAP = 60;

export interface DuplicateMatch {
  matched_invoice_id: string;
  confidence_score: number;
  method: "ml";
  reason: string;
  explanation: ExplanationItem[];
}

/** `candidate` / `existing` rows: id, invoice_number, amount, tax_amount,
 * po_id, invoice_date, department. `existing` = the same party's other invoices. */
export function detectDuplicate(candidate: DupInvoice, existing: DupInvoice[]): DuplicateMatch | null {
  const model = loadDuplicateModel();
  const names = model.feature_names;
  const rows: DupInvoice[] = [];
  const featsList: Features[] = [];
  for (const other of existing) {
    if (other.id && other.id === candidate.id) continue;
    const f = pairFeatures(candidate, other);
    if (f.day_gap > MAX_DAY_GAP) continue;
    // Strict gate: same party (by caller) and every field identical.
    if (
      !(
        f.day_gap === 0 && f.amount_exact && f.tax_rel_gap === 0 && f.num_exact && f.dept_match &&
        (!f.both_have_po || f.same_po)
      )
    ) continue;
    featsList.push(f);
    rows.push(other);
  }
  if (!rows.length) return null;

  const probs = featsList.map((f) => model.clf.predict(vectorOf(f, names)));
  let i = 0;
  for (let k = 1; k < probs.length; k++) if (probs[k] > probs[i]) i = k; // numpy argmax: first max
  const p = probs[i];
  if (p < model.threshold) return null;
  const f = featsList[i];
  const bits = [`model ${(p * 100).toFixed(0)}% confident`];
  if (f.amount_exact) bits.push("exact amount");
  else if (f.amount_rel_gap < 0.02) bits.push("amount within 2%");
  if (f.same_po) bits.push("same PO");
  else if (f.num_ratio >= 0.85 || f.num_partial >= 0.9) bits.push(`invoice # ${(f.num_ratio * 100).toFixed(0)}% similar`);
  bits.push(`${Math.trunc(f.day_gap)}d apart`);
  const x = vectorOf(f, names);
  return {
    matched_invoice_id: String(rows[i].id),
    confidence_score: round(Math.max(0, Math.min(1, p)), 4),
    method: "ml",
    reason: bits.join("; "),
    explanation: featureContributions(model.clf, x, names),
  };
}

// ---- model status -----------------------------------------------------------

/** Shape server/mappers.ts mapMlModel reads (same as ml-service GET /models).
 * Always the shared bootstrap model — per-company retraining was dropped. */
export function modelStatus(): { duplicate: Record<string, unknown>; delay: Record<string, unknown> } {
  const info = (m: ModelMeta, extra: Record<string, unknown> = {}) => ({
    status: "trained",
    source: "bootstrap",
    method: "ml",
    model_version: m.version,
    trained_at: m.trained_at,
    n_rows: m.n_rows,
    feature_count: m.feature_names.length,
    ...extra,
    metrics: m.metrics ?? {},
  });
  const dup = loadDuplicateModel();
  return { duplicate: info(dup, { threshold: dup.threshold }), delay: info(loadDelayModel()) };
}
