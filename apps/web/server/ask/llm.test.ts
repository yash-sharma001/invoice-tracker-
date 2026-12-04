// Port of services/genai-service/tests/test_llm_invoice_summary.py (offline path).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invoiceFacts, summariseInvoice } from "./llm";

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
});
afterEach(() => {
  if (savedKey !== undefined) process.env.LLM_API_KEY = savedKey;
});

describe("summariseInvoice (offline)", () => {
  it("payable", async () => {
    const s = await summariseInvoice({
      invoice_number: "VER/2526/108",
      direction: "payable",
      amount: 2100000,
      tax_amount: 240000,
      department: "Logistics",
      due_date: "2026-09-05",
      vendor: { name: "Vertex Cables and Conduits" },
      lineItems: [],
    });
    expect(s).toContain("Vertex Cables and Conduits");
    expect(s).toContain("billed by");
    expect(s).toContain("2,340,000"); // amount + tax, comma-formatted
  });

  it("receivable (numeric columns arrive as strings from postgres)", async () => {
    const s = await summariseInvoice({
      invoice_number: "2026-27/004",
      direction: "receivable",
      amount: "2343000.00",
      tax_amount: "421740.00",
      department: "IT",
      due_date: "2026-06-03",
      customer: { name: "State Bank of India" },
      lineItems: [],
    });
    expect(s).toBe("₹2,764,740 owed to State Bank of India for IT, due 2026-06-03.");
  });
});

it("invoiceFacts includes line items and capped document text", () => {
  const f = invoiceFacts({
    invoice_number: "A-1",
    amount: "100",
    tax_amount: "18",
    vendor: { name: "V" },
    lineItems: [{ description: "Cable", quantity: "2" }, { description: null }],
    extracted_text: "x".repeat(20000),
  });
  expect(f).toContain("vendor V");
  expect(f).toContain("Line items: Cable x2.");
  expect(f.split("Document text:\n")[1]).toHaveLength(12000);
});
