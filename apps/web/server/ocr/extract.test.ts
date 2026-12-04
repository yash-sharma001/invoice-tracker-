// Port of services/ocr-service/tests/test_extract.py (regex path + mocked LLM).
import { describe, expect, it } from "vitest";
import { combinePages, extract, extractFieldsRegex } from "./extract";

const SAMPLE = `
Vendor: Globex Corp
Invoice Number: GLBX/26-27/0042
Invoice Date: 2026-08-01
Due Date: 2026-08-31
Grand Total: 2,36,000.00
GST Amount: 36,000.00
`;

// What real-invoice OCR looks like: two-column header interleaved, labels and
// values on separate lines, "05 Sep 2026" dates, Subtotal vs Total Due.
const REAL = `
Dell Technologies India Pvt. Ltd.
DLF Cyber City, Building 10, Tower B
Gurugram, Haryana 122002, India
GSTIN: 06AACD1234E1ZP
BILL TO
INVOICE NUMBER
Acme Finance Corp Pvt. Ltd.
Procurement Department
Plot 42, Sector 18
Noida, Uttar Pradesh 201301
GSTIN: 09AAECA5678F1Z2
INV-DELL-2026-08421
INVOICE DATE
05 Sep 2026
DUE DATE
05 Oct 2026
PO NUMBER
PO-2026-3391
Dell 65W USB-C AC Adapter (Laptop Charger) IT Infrastructure 10 2,499.00 24,990.00
Subtotal 24,990.00
CGST @ 9% 2,249.10
SGST @ 9% 2,249.10
Total Due (INR) 29,488.20
Payment Terms: Net 30 days from invoice date.
`;

const DIGITAL = [{ page: 0, method: "direct" as const, confidence: 1.0 }];
const offline = { llm: async () => null };

describe("combinePages", () => {
  it("direct page keeps conf 1.0; ocr page carries its avg_confidence", () => {
    const combined = combinePages(
      [
        { page_num: 0, method: "direct", direct_text: "page one text" },
        { page_num: 1, method: "ocr", direct_text: null },
      ],
      { 1: { text: "page two ocr", avg_confidence: 0.83 } },
    );
    expect(combined.full_text).toBe("page one text\npage two ocr");
    expect(combined.source_map[0].confidence).toBe(1.0);
    expect(combined.source_map[1]).toEqual({ page: 1, method: "ocr", confidence: 0.83 });
  });
});

describe("extractFieldsRegex", () => {
  it("clean labelled template", () => {
    const f = extractFieldsRegex(SAMPLE);
    expect(f.invoice_number).toBe("GLBX/26-27/0042");
    expect(f.invoice_date).toBe("2026-08-01");
    expect(f.due_date).toBe("2026-08-31");
    // raw grand total (incl. tax) — extract() converts to pre-tax
    expect(f.amount).toBe(236000.0);
    expect(f.tax_amount).toBe(36000.0);
    expect(f.vendor_name).toBe("Globex Corp");
  });

  it("real-invoice OCR layout", () => {
    const r = extractFieldsRegex(REAL);
    expect(r.invoice_number).toBe("INV-DELL-2026-08421");
    expect(r.invoice_date).toBe("2026-09-05");
    expect(r.due_date).toBe("2026-10-05");
    expect(r.amount).toBe(29488.2); // raw Total Due (incl. tax)
    expect(r.tax_amount).toBe(4498.2); // CGST + SGST
    expect(r.vendor_name).toContain("Dell"); // seller, not "Acme"
  });

  it('"TAX INVOICE" heading / "GST No" are not the tax label', () => {
    const heading = extractFieldsRegex(
      "TAX INVOICE\nGlobex Corp\nGSTIN: 27AAACG1234F1Z5\nInvoice Number: GX-2026-77\n" +
        "Invoice Date: 2026-11-30\nSubtotal: 10,000.00\nGST 18%: 1,800.00\nTotal: 11,800.00\n",
    );
    expect(heading.tax_amount).toBe(1800.0);
    expect(heading.amount).toBe(11800.0);

    const gstNo = extractFieldsRegex("GST No: 27AAACG1234F1Z5\nSubtotal 5,000.00\nTax Amount 900.00\nGrand Total 5,900.00");
    expect(gstNo.tax_amount).toBe(900.0);
  });
});

describe("extract", () => {
  it("fully digital, regex path -> base 0.5, grand total becomes pre-tax", async () => {
    const ex = await extract(SAMPLE, DIGITAL, offline);
    expect(ex.invoice_number).toBe("GLBX/26-27/0042");
    expect(ex.field_confidences.amount).toBe(0.5);
    expect(ex.field_confidences.vendor_name).toBeGreaterThan(0);
    expect(ex.amount).toBe(200000.0);
  });

  it("regex base (0.5) already below a 0.6 OCR cap", async () => {
    const ex = await extract(SAMPLE, [{ page: 0, method: "ocr", confidence: 0.6 }], offline);
    for (const c of Object.values(ex.field_confidences)) expect([0.0, 0.5]).toContain(c);
  });

  it("LLM path (base 0.97) is capped by a low OCR page confidence", async () => {
    const llm = async () => ({
      vendor_name: "Globex Corp",
      invoice_number: "GLBX/26-27/0042",
      invoice_date: "2026-08-01",
      due_date: "2026-08-31",
      amount: 236000.0,
      tax_amount: 36000.0,
      line_items: [],
    });
    const capped = await extract(SAMPLE, [{ page: 0, method: "ocr", confidence: 0.6 }], { llm });
    for (const c of Object.values(capped.field_confidences)) expect([0.0, 0.6]).toContain(c);
    const digital = await extract(SAMPLE, DIGITAL, { llm });
    expect(digital.field_confidences.amount).toBe(0.97);
    expect(digital.amount).toBe(200000.0);
  });

  it("an LLM error falls back to the regex extractor", async () => {
    const ex = await extract(SAMPLE, DIGITAL, {
      llm: async () => {
        throw new Error("boom");
      },
    });
    expect(ex.field_confidences.amount).toBe(0.5);
    expect(ex.invoice_number).toBe("GLBX/26-27/0042");
  });

  it("normalises LLM line items and string amounts", async () => {
    const ex = await extract("x", DIGITAL, {
      llm: async () => ({ amount: "1,180.00", tax_amount: "180", line_items: [{ description: " a ", quantity: "2", line_amount: 1000 }, "junk"] }),
    });
    expect(ex.amount).toBe(1000);
    expect(ex.line_items).toEqual([{ description: "a", quantity: 2, unit_price: 0, line_amount: 1000 }]);
  });

  it("a missing field stays at 0.0", async () => {
    const ex = await extract("nothing useful here at all, no fields", DIGITAL, offline);
    expect(ex.field_confidences.amount).toBe(0.0);
    expect(ex.amount).toBeNull();
  });
});
