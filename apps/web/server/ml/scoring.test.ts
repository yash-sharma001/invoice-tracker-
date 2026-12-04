/**
 * Parity with the Python ml-service. Fixtures (inputs + Python outputs) are
 * produced by export/make_fixtures.py inside the ml-service Docker image.
 */
import { describe, expect, it } from "vitest";
import delayFx from "./__fixtures__/delay.json";
import dupFx from "./__fixtures__/duplicate.json";
import fuzzFx from "./__fixtures__/fuzz.json";
import { partialRatio, ratio, tokenSortRatio } from "./fuzz";
import { DUP_FEATURE_NAMES, delayFeatures, pairFeatures, roundHalfEven } from "./features";
import { detectDuplicate, loadDelayModel, loadDuplicateModel, modelStatus, predictDelay } from "./scoring";

const PROB_TOL = 1e-4;
const SHAP_TOL = 1e-4;

function expectClose(a: number[], b: number[], tol: number) {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThanOrEqual(tol);
}

function expectExplanation(ts: any[], py: any[]) {
  expect(ts.map((e) => e.feature)).toEqual(py.map((e) => e.feature));
  ts.forEach((e, i) => {
    expect(e.label).toBe(py[i].label);
    expect(e.direction).toBe(py[i].direction);
    expect(Math.abs(e.value - py[i].value)).toBeLessThanOrEqual(1e-4);
    expect(Math.abs(e.contribution - py[i].contribution)).toBeLessThanOrEqual(2e-4);
  });
}

const stats = { maxProbErr: 0, maxShapErr: 0, maxRegErr: 0 };

describe("delay model", () => {
  const m = loadDelayModel();

  it.each(delayFx.cases.map((c: any, i: number) => [i, c]))("case %i matches predict_delay", (_i, c: any) => {
    const feats = delayFeatures(c.invoice, c.paid_history);
    expectClose(m.feature_names.map((n) => feats[n]), c.features, 1e-12);

    const prob = m.clf.predict(c.features);
    stats.maxProbErr = Math.max(stats.maxProbErr, Math.abs(prob - c.prob));
    expect(Math.abs(prob - c.prob)).toBeLessThanOrEqual(PROB_TOL);

    const shap = m.clf.shap(c.features);
    stats.maxShapErr = Math.max(stats.maxShapErr, ...shap.map((v, k) => Math.abs(v - c.shap[k])));
    expectClose(shap, c.shap, SHAP_TOL);

    const out = predictDelay(c.invoice, c.paid_history);
    expect(Math.abs(out.delay_probability - c.python.delay_probability)).toBeLessThanOrEqual(PROB_TOL);
    expect(out.predicted_delay_days).toBe(c.python.predicted_delay_days);
    expect(out.model_version).toBe(c.python.model_version);
    expectExplanation(out.explanation, c.python.explanation);
  });

  it("raw feature vectors (incl. values on split thresholds) match predict_proba / predict / shap", () => {
    for (const v of delayFx.vectors as any[]) {
      const p = m.clf.predict(v.x);
      const r = m.reg.predict(v.x);
      stats.maxProbErr = Math.max(stats.maxProbErr, Math.abs(p - v.prob));
      stats.maxRegErr = Math.max(stats.maxRegErr, Math.abs(r - v.reg));
      expect(Math.abs(p - v.prob)).toBeLessThanOrEqual(PROB_TOL);
      expect(Math.abs(r - v.reg)).toBeLessThanOrEqual(1e-3);
      expect(Math.max(0, roundHalfEven(r))).toBe(Math.max(0, roundHalfEven(v.reg)));
      const s = m.clf.shap(v.x);
      stats.maxShapErr = Math.max(stats.maxShapErr, ...s.map((x, k) => Math.abs(x - v.shap[k])));
      expectClose(s, v.shap, SHAP_TOL);
    }
  });
});

describe("duplicate model", () => {
  const m = loadDuplicateModel();

  it.each(dupFx.pairs.map((p: any, i: number) => [i, p]))("pair %i features + proba + shap", (_i, p: any) => {
    const f = pairFeatures(p.a, p.b);
    for (const n of DUP_FEATURE_NAMES) expect(Math.abs(f[n] - p.features[n])).toBeLessThanOrEqual(1e-9);
    const x = DUP_FEATURE_NAMES.map((n) => p.features[n]);
    const prob = m.clf.predict(x);
    stats.maxProbErr = Math.max(stats.maxProbErr, Math.abs(prob - p.prob));
    expect(Math.abs(prob - p.prob)).toBeLessThanOrEqual(PROB_TOL);
    expectClose(m.clf.shap(x), p.shap, SHAP_TOL);
  });

  it.each(dupFx.scenarios.map((s: any, i: number) => [i, s]))("detect scenario %i", (_i, s: any) => {
    const got = detectDuplicate(s.candidate, s.existing);
    if (!s.python) {
      expect(got).toBeNull();
      return;
    }
    expect(got).not.toBeNull();
    expect(got!.matched_invoice_id).toBe(s.python.matched_invoice_id);
    expect(Math.abs(got!.confidence_score - s.python.confidence_score)).toBeLessThanOrEqual(PROB_TOL);
    expect(got!.method).toBe("ml");
    expect(got!.reason).toBe(s.python.reason);
    expectExplanation(got!.explanation, s.python.explanation);
  });

  it("raw feature vectors match predict_proba / shap", () => {
    for (const v of dupFx.vectors as any[]) {
      const p = m.clf.predict(v.x);
      stats.maxProbErr = Math.max(stats.maxProbErr, Math.abs(p - v.prob));
      expect(Math.abs(p - v.prob)).toBeLessThanOrEqual(PROB_TOL);
      expect(p >= m.threshold).toBe(v.prob >= m.threshold);
      const s = m.clf.shap(v.x);
      stats.maxShapErr = Math.max(stats.maxShapErr, ...s.map((x, k) => Math.abs(x - v.shap[k])));
      expectClose(s, v.shap, SHAP_TOL);
    }
  });
});

describe("rapidfuzz port", () => {
  it.each(fuzzFx.cases.map((c: any) => [c.a, c.b, c]))("%j vs %j", (a, b, c: any) => {
    expect(ratio(a, b)).toBeCloseTo(c.ratio, 9);
    expect(partialRatio(a, b)).toBeCloseTo(c.partial, 9);
    expect(tokenSortRatio(a, b)).toBeCloseTo(c.token_sort, 9);
  });
});

describe("modelStatus", () => {
  it("has the fields mapMlModel reads", () => {
    const s = modelStatus();
    expect(s.duplicate).toMatchObject({ status: "trained", method: "ml", threshold: 0.9, feature_count: 13 });
    expect(s.delay).toMatchObject({ status: "trained", method: "ml", feature_count: 13 });
    expect(s.delay.model_version).toBe(delayFx.cases[0].python.model_version);
    expect((s.delay.metrics as any).roc_auc).toBeTypeOf("number");
  });

  it("reports parity error stats", () => {
    // printed for the record; the per-case assertions above are the real gate
    console.log("parity max abs err:", JSON.stringify(stats));
  });
});
