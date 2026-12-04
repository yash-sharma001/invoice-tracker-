// End-to-end pipeline on hand-built PDFs, with the DB and LLM stubbed out.
import { describe, expect, it } from "vitest";
import { extractDocument, readDocument, type PipelineDeps } from "./pipeline";
import { scannedPdf, textPdf } from "./testPdf";

const LINES = [
  "Globex Corp",
  "Vendor: Globex Corp",
  "Invoice Number: GX-2026-0042",
  "Invoice Date: 2026-08-01",
  "Due Date: 2026-08-31",
  "Bill To: Acme Private Limited",
  "Subtotal 10,000.00",
  "GST 18% 1,800.00",
  "Grand Total 11,800.00",
];

function stubs(over: Partial<PipelineDeps> = {}) {
  const queued: { draft: any; issues: string[]; companyId: string }[] = [];
  const deps: PipelineDeps = {
    llm: async () => null,
    visionEnabled: () => false,
    fetchCompanySettings: async () => ({ name: "Acme Private Limited", aliases: [] }),
    findExistingByNumber: async () => [],
    insertReviewQueue: async (draft, issues, companyId) => {
      queued.push({ draft, issues, companyId });
      return "rq-1";
    },
    ...over,
  };
  return { deps, queued };
}

describe("readDocument", () => {
  it("reads a digital PDF page directly, one line per printed line", async () => {
    const r = await readDocument(textPdf(LINES), "application/pdf");
    expect(r.source_map).toEqual([{ page: 0, method: "direct", confidence: 1 }]);
    expect(r.full_text.split("\n")).toContain("Invoice Number: GX-2026-0042");
    expect(r.errors).toEqual([]);
  });

  it("scanned PDF without an LLM -> clear issue, no text", async () => {
    const r = await readDocument(scannedPdf(), "application/pdf", { visionEnabled: () => false });
    expect(r.full_text).toBe("");
    expect(r.source_map[0].method).toBe("ocr");
    expect(r.errors[0]).toMatch(/no text layer/);
  });

  it("scanned PDF with vision -> embedded scan image sent as PNG", async () => {
    let seen: { mime: string; png: boolean } | null = null;
    const r = await readDocument(scannedPdf(), "application/pdf", {
      visionEnabled: () => true,
      vision: async (img, mime) => {
        seen = { mime, png: img[0] === 0x89 && img[1] === 0x50 };
        return LINES.join("\n");
      },
    });
    expect(seen).toEqual({ mime: "image/png", png: true });
    expect(r.source_map).toEqual([{ page: 0, method: "ocr", confidence: 0.95 }]);
    expect(r.full_text).toContain("GX-2026-0042");
  });

  it("images: TIFF rejected, no-LLM explained", async () => {
    const tiff = await readDocument(new Uint8Array([0x49, 0x49, 0x2a, 0, 1, 2]), "image/tiff", { visionEnabled: () => true });
    expect(tiff.errors[0]).toMatch(/TIFF/);
    const jpg = await readDocument(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1]), "image/jpeg", { visionEnabled: () => false });
    expect(jpg.errors[0]).toMatch(/LLM_API_KEY/);
  });
});

describe("extractDocument", () => {
  it("digital PDF, regex path: fields + direction, invalid -> review_queue", async () => {
    const { deps, queued } = stubs();
    const r = await extractDocument({ filename: "gx.pdf", contentType: "application/pdf", bytes: textPdf(LINES) }, "co-1", { deps });
    const f = r.extracted_fields as any;
    expect(f.invoice_number).toBe("GX-2026-0042");
    expect(f.vendor_name).toBe("Globex Corp");
    expect(f.amount).toBe(10000);
    expect(f.tax_amount).toBe(1800);
    expect(r.direction).toBe("payable");
    expect(r.direction_detected).toBe(true);
    expect(r.counterparty_name).toBe("Globex Corp");
    // regex confidences (0.5) fail validation -> queued
    expect(r.valid).toBe(false);
    expect(r.review_queue_id).toBe("rq-1");
    expect(queued[0].companyId).toBe("co-1");
    expect(queued[0].draft.filename).toBe("gx.pdf");
    expect(queued[0].draft.full_text).toContain("Grand Total");
    expect(Object.keys(r).sort()).toEqual(
      [
        "counterparty_name", "direction", "direction_detected", "extracted_fields", "full_text",
        "issues", "possible_duplicate", "review_queue_id", "source_map", "valid",
      ].sort(),
    );
  });

  it("LLM path on a digital PDF is valid and not queued; duplicate flips it", async () => {
    const llm = async () => ({
      vendor_name: "Globex Corp", buyer_name: "Acme Private Limited", invoice_number: "GX-2026-0042",
      invoice_date: "2026-08-01", due_date: "2026-08-31", amount: 11800, tax_amount: 1800, line_items: [],
    });
    const ok = stubs({ llm });
    const r = await extractDocument({ bytes: textPdf(LINES), contentType: "application/pdf" }, "co-1", { deps: ok.deps });
    expect(r.valid).toBe(true);
    expect(r.review_queue_id).toBeNull();
    expect(ok.queued).toHaveLength(0);

    const dup = stubs({
      llm,
      findExistingByNumber: async () => [
        { id: "abcdef12-0000", invoice_number: "GX-2026-0042", invoice_date: "2026-08-01", amount: 10000, vendor_name: "Globex Corp" },
      ],
    });
    const d = await extractDocument({ bytes: textPdf(LINES) }, "co-1", { deps: dup.deps });
    expect(d.valid).toBe(false);
    expect(d.issues[0]).toBe("already in the system: invoice GX-2026-0042 (abcdef12) — a duplicate cannot be committed");
    expect(d.possible_duplicate?.id).toBe("abcdef12-0000");
  });

  it("alwaysQueue (bulk) queues even a valid result, and unreadable docs", async () => {
    const { deps, queued } = stubs();
    const r = await extractDocument({ bytes: scannedPdf(), filename: "scan.pdf" }, "co-1", { deps, alwaysQueue: true });
    expect(r.valid).toBe(false);
    expect(r.extracted_fields).toEqual({});
    expect(r.issues[0]).toMatch(/no text layer/);
    expect(r.review_queue_id).toBe("rq-1");
    expect(queued).toHaveLength(1);
  });

  it("a failing DB lookup degrades instead of throwing", async () => {
    const { deps } = stubs({
      fetchCompanySettings: async () => {
        throw new Error("db down");
      },
      insertReviewQueue: async () => {
        throw new Error("db down");
      },
    });
    const r = await extractDocument({ bytes: textPdf(LINES) }, "co-1", { deps });
    expect(r.direction_detected).toBe(false);
    expect(r.review_queue_id).toBeNull();
  });
});
