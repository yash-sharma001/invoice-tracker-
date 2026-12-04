import { describe, expect, it, vi } from "vitest";

const VENDOR_ID = "11111111-1111-1111-1111-111111111111";
const state: { existing: string[]; inserted: any[] } = { existing: [], inserted: [] };

// A stand-in for postgres.js's tagged-template client: answers the three
// queries importInvoicesRows makes, and records what gets inserted.
vi.mock("./db", () => {
  const sql: any = (strings: any, ...vals: any[]) => {
    if (!Array.isArray(strings) || !("raw" in strings)) return { helper: strings }; // sql(rows, cols)
    const text = strings.join("?");
    if (text.includes("FROM vendors")) return Promise.resolve([{ id: VENDOR_ID }]);
    if (text.includes("SELECT vendor_id, invoice_number")) {
      return Promise.resolve(
        state.existing.map((k) => {
          const [vendor_id, invoice_number] = k.split("|");
          return { vendor_id, invoice_number };
        }),
      );
    }
    if (text.includes("INSERT INTO invoices")) {
      const rows = vals[0].helper as any[];
      state.inserted.push(...rows);
      return Promise.resolve(rows.map((_, i) => ({ id: `new-${i}` })));
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { sql };
});

import { importInvoicesRows } from "./csvImport";

const row = (invoiceNumber: string) => ({
  invoiceNumber,
  vendorId: VENDOR_ID,
  direction: "PAYABLE",
  invoiceDate: "2024-01-01",
  dueDate: "2024-01-31",
  amount: 100,
  taxAmount: 0,
  department: "IT",
  source: "csv",
});

function reset(existing: string[]) {
  state.existing = existing;
  state.inserted = [];
}

describe("importInvoicesRows dedup", () => {
  it("skips a row that collides with an existing invoice for the same vendor", async () => {
    reset([`${VENDOR_ID}|INV-1`]);
    const result = await importInvoicesRows("company-a", [row("INV-1")]);
    expect(result.created).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors[0].message).toMatch(/Duplicate invoice/);
  });

  it("skips the second of two rows in the same batch sharing a vendor+invoice number", async () => {
    reset([]);
    const result = await importInvoicesRows("company-a", [row("INV-2"), row("INV-2")]);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors[0].row).toBe(2);
  });

  it("imports a row whose vendor+invoice number key is new, stamped with the company", async () => {
    reset([`${VENDOR_ID}|INV-OTHER`]);
    const result = await importInvoicesRows("company-a", [row("INV-3")]);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(0);
    expect(state.inserted[0]).toMatchObject({ company_id: "company-a", invoice_number: "INV-3", vendor_id: VENDOR_ID });
  });
});
