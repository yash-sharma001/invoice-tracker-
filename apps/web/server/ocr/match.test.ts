// Port of services/ocr-service/tests/test_match.py
import { describe, expect, it } from "vitest";
import { inferDirection, sequenceRatio } from "./match";

const COMPANY = { name: "Acme Private Limited", aliases: ["Acme Pvt Ltd"] };

describe("inferDirection", () => {
  it("we're the buyer -> payable", () => {
    const r = inferDirection("Globex Corp", "ACME PVT. LTD.", COMPANY);
    expect(r.direction).toBe("payable");
    expect(r.counterparty_name).toBe("Globex Corp");
  });

  it("we're the vendor -> receivable", () => {
    const r = inferDirection("Acme Private Limited", "Some Customer Co", COMPANY);
    expect(r.direction).toBe("receivable");
    expect(r.counterparty_name).toBe("Some Customer Co");
  });

  it("neither side matches -> no guess", () => {
    expect(inferDirection("Globex Corp", "Initech LLC", COMPANY).direction).toBeNull();
  });

  it("no company configured -> no guess", () => {
    expect(inferDirection("Globex Corp", "Acme Pvt Ltd", { name: "", aliases: [] }).direction).toBeNull();
  });

  it("abbreviated company name vs the invoice's full legal name", () => {
    const r = inferDirection(
      "Settlemint India Services Private Limited",
      "State Bank of India, IT-Internet Banking Department (ISD)",
      { name: "settlemint india", aliases: [] },
    );
    expect(r.direction).toBe("receivable");
  });
});

describe("sequenceRatio matches difflib.SequenceMatcher.ratio", () => {
  it.each([
    ["abcd", "bcde", 0.75],
    ["settlemint india services", "settlemint india", 0.780487804878],
    ["", "", 1.0],
    ["abc", "", 0.0],
  ])("%s / %s", (a, b, want) => {
    expect(sequenceRatio(a, b)).toBeCloseTo(want, 9);
  });
});
