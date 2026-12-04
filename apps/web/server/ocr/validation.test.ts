// Port of services/ocr-service/tests/test_validation.py
import { describe, expect, it } from "vitest";
import { validate } from "./validation";

const conf = (over: Record<string, number> = {}) => ({
  vendor_name: 0.95,
  invoice_number: 0.95,
  invoice_date: 0.95,
  due_date: 0.95,
  amount: 0.95,
  tax_amount: 0.95,
  ...over,
});

const good = {
  vendor_name: "Globex Corp",
  invoice_number: "GLBX/1",
  invoice_date: "2026-08-01",
  due_date: "2026-08-31",
  amount: 200000.0, // pre-tax, same basis as line_amount — see extract()
  tax_amount: 36000.0,
  line_items: [{ description: "svc", line_amount: 200000.0 }],
  field_confidences: conf(),
};

describe("validate", () => {
  it("clean draft passes", () => {
    expect(validate(good)).toEqual({ valid: true, issues: [] });
  });

  it("low confidence on a financial field (0.92 bar)", () => {
    const { valid, issues } = validate({ ...good, field_confidences: conf({ amount: 0.85 }) });
    expect(valid).toBe(false);
    expect(issues).toContain("low confidence on amount: 0.85 (need 0.92)");
  });

  it("descriptive field at 0.85 is fine (0.80 bar)", () => {
    expect(validate({ ...good, field_confidences: conf({ vendor_name: 0.85 }) }).valid).toBe(true);
  });

  it("informational fields never block", () => {
    expect(validate({ ...good, field_confidences: conf({ due_date: 0, buyer_name: 0 }) }).valid).toBe(true);
  });

  it("arithmetic mismatch", () => {
    const { valid, issues } = validate({ ...good, amount: 250000.0 });
    expect(valid).toBe(false);
    expect(issues.some((i) => i.includes("!= amount"))).toBe(true);
  });

  it("missing a required field", () => {
    const { valid, issues } = validate({ ...good, invoice_number: null });
    expect(valid).toBe(false);
    expect(issues.some((i) => i.includes("missing required"))).toBe(true);
  });

  it("no line items -> arithmetic check skipped", () => {
    expect(validate({ ...good, line_items: [] }).valid).toBe(true);
  });
});
