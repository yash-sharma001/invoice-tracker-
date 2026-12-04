// Port of services/ocr-service/tests/test_routing.py
import { describe, expect, it } from "vitest";
import { imageKind, isPdf, isRealText } from "./routing";

const DIGITAL = `
ACME SUPPLIES PVT LTD
Invoice Number: ACME/26-27/1099
Invoice Date: 2026-08-14   Due Date: 2026-09-13
Vendor: ACME Supplies Pvt Ltd (GST 27AAACA1234A1Z5)
Total Amount: 1,20,000.00   GST Amount: 21,600.00
Terms: R&D services, net 30
`;

// what a bad embedded OCR layer looks like: short tokens, punctuation soup
const GARBLED = "l|1 ~= ¬¬ \x0c fl1 .. ,, // \x01\x02 rn rn cl cl 1I1I ~~ ¤¤ €€ °° ±±";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("isRealText", () => {
  it("routes digital vs garbled", () => {
    expect(isRealText(DIGITAL)).toBe(true);
    expect(isRealText(GARBLED)).toBe(false);
    expect(isRealText("")).toBe(false);
    expect(isRealText("Invoice 12")).toBe(false); // too short
    expect(isRealText("x ".repeat(60))).toBe(false); // avg word len <= 2
  });

  it("apostrophes / ampersands / currency are not gibberish", () => {
    expect(
      isRealText(
        "Vendor's invoice for R&D work, total ₹1,20,000 incl. (GST). " +
          "Payment due 2026-09-13. Reference PO-2026-1001 for the engagement.",
      ),
    ).toBe(true);
  });
});

describe("isPdf / imageKind", () => {
  it("sniffs", () => {
    expect(isPdf(bytes("%PDF-1.7\n..."), null)).toBe(true);
    expect(isPdf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), "image/png")).toBe(false);
    expect(isPdf(bytes("anything"), "application/pdf")).toBe(true);
    expect(imageKind(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), null)).toBe("png");
    expect(imageKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), null)).toBe("jpeg");
    expect(imageKind(new Uint8Array([0x49, 0x49, 0x2a, 0x00]), null)).toBe("tiff");
  });
});
