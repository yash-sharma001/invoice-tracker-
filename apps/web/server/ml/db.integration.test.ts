/**
 * scoreInvoice & friends against a real Postgres with apps/web/db/schema.sql.
 * Skipped unless DATABASE_URL is set, e.g.
 *   DATABASE_URL=postgres://postgres:pw@localhost:55432/lite npx vitest run server/ml
 * Creates two throwaway companies and deletes everything it made afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../db";
import {
  checkDuplicate,
  getDelayPredictions,
  getDuplicateFlags,
  predictDelay,
  reviewDuplicateFlag,
  scoreInvoice,
} from "./index";

const run = Boolean(process.env.DATABASE_URL);

describe.skipIf(!run)("ml scoring against Postgres", () => {
  const company = randomUUID();
  const otherCompany = randomUUID();
  const vendor = randomUUID();
  const customer = randomUUID();
  const ids = {
    paid1: randomUUID(), paid2: randomUUID(), paid3: randomUUID(),
    r1: randomUUID(), r2: randomUUID(), r3: randomUUID(), r4: randomUUID(), r5: randomUUID(),
    p1: randomUUID(), p2: randomUUID(),
    foreign: randomUUID(),
  };
  const foreignCustomer = randomUUID();

  async function rec(id: string, n: string, amount: number, date: string, due: string, status = "unpaid", c = company, cust = customer) {
    await sql`INSERT INTO invoices (id, company_id, direction, customer_id, invoice_number, amount, tax_amount,
                                    invoice_date, due_date, department, payment_status)
              VALUES (${id}, ${c}, 'receivable', ${cust}, ${n}, ${amount}, ${amount * 0.18}, ${date}, ${due}, 'IT', ${status})`;
  }
  // invoices_vendor_number_key UNIQUE (vendor_id, invoice_number): a vendor can't
  // have two saved invoices with the same number, so a saved payable can never
  // pass the strict duplicate gate (num_exact) — only checkDuplicate can match.
  async function pay(id: string, n: string, amount: number, date: string) {
    await sql`INSERT INTO invoices (id, company_id, direction, vendor_id, invoice_number, amount, tax_amount,
                                    invoice_date, due_date, department)
              VALUES (${id}, ${company}, 'payable', ${vendor}, ${n}, ${amount}, 0, ${date}, '2026-12-31', 'Facilities')`;
  }

  beforeAll(async () => {
    await sql`INSERT INTO companies (id, name) VALUES (${company}, 'ml-test-co'), (${otherCompany}, 'ml-test-other')`;
    await sql`INSERT INTO vendors (id, company_id, name) VALUES (${vendor}, ${company}, 'ml-test-vendor')`;
    await sql`INSERT INTO customers (id, company_id, name) VALUES (${customer}, ${company}, 'ml-test-customer'),
                                                                  (${foreignCustomer}, ${otherCompany}, 'ml-test-foreign')`;
    // payment history: 1 on time, 2 late
    await rec(ids.paid1, "INV-P1", 1000, "2026-01-05", "2026-02-04", "paid");
    await rec(ids.paid2, "INV-P2", 2000, "2026-02-05", "2026-03-07", "paid");
    await rec(ids.paid3, "INV-P3", 3000, "2026-03-05", "2026-04-04", "paid");
    await sql`INSERT INTO payments (invoice_id, company_id, paid_at, amount_paid) VALUES
      (${ids.paid1}, ${company}, '2026-02-01T10:00:00Z', 1180),
      (${ids.paid2}, ${company}, '2026-03-20T10:00:00Z', 2360),
      (${ids.paid3}, ${company}, '2026-04-30T10:00:00Z', 3540),
      (${ids.paid3}, ${company}, '2026-05-30T10:00:00Z', 1)`;
    // open receivables; r3 is an exact re-entry of r1, r4 of r2; r5 = r2 but 61 days later
    await rec(ids.r1, "INV-2026-0100", 54321.5, "2026-06-10", "2026-07-10");
    await rec(ids.r2, "INV-2026-0101", 800, "2026-06-12", "2026-07-12");
    await rec(ids.r3, "INV-2026-0100", 54321.5, "2026-06-10", "2026-07-10");
    await rec(ids.r4, "INV-2026-0101", 800, "2026-06-12", "2026-07-12");
    await rec(ids.r5, "INV-2026-0101", 800, "2026-08-12", "2026-09-12");
    await pay(ids.p1, "BILL-77", 999.99, "2026-05-01");
    await pay(ids.p2, "BILL-78", 999.99, "2026-05-01");
    // another company's identical invoice must never be matched / read
    await rec(ids.foreign, "INV-2026-0100", 54321.5, "2026-06-10", "2026-07-10", "unpaid", otherCompany, foreignCustomer);
  });

  afterAll(async () => {
    for (const c of [company, otherCompany]) {
      await sql`DELETE FROM delay_predictions WHERE company_id = ${c}`;
      await sql`DELETE FROM duplicate_flags WHERE company_id = ${c}`;
      await sql`DELETE FROM payments WHERE company_id = ${c}`;
      await sql`DELETE FROM invoices WHERE company_id = ${c}`;
      await sql`DELETE FROM vendors WHERE company_id = ${c}`;
      await sql`DELETE FROM customers WHERE company_id = ${c}`;
      await sql`DELETE FROM companies WHERE id = ${c}`;
    }
    await sql.end();
  });

  const history = [
    { due_date: "2026-02-04", paid_at: "2026-02-01T10:00:00.000Z" },
    { due_date: "2026-03-07", paid_at: "2026-03-20T10:00:00.000Z" },
    { due_date: "2026-04-04", paid_at: "2026-04-30T10:00:00.000Z" },
  ];

  it("flags an exact re-entered receivable and writes its delay prediction", async () => {
    const res = await scoreInvoice(ids.r3, company);
    expect(res!.duplicate!.matched_invoice_id).toBe(ids.r1);
    const expected = predictDelay(
      { amount: "54321.50", tax_amount: String(54321.5 * 0.18), department: "IT", invoice_date: "2026-06-10", direction: "receivable" },
      history,
    );
    expect(res!.delay_prediction).toEqual(expected);

    const flags = await getDuplicateFlags(company, [ids.r3, ids.r2, "not-a-uuid"]);
    expect(Object.keys(flags)).toEqual([ids.r3]);
    expect(flags[ids.r3]).toMatchObject({
      invoice_id: ids.r3, matched_invoice_id: ids.r1, method: "ml", reviewed_status: "unreviewed",
      confidence_score: res!.duplicate!.confidence_score.toFixed(4),
    });
    expect(flags[ids.r3].explanation).toEqual(res!.duplicate!.explanation);

    const delays = await getDelayPredictions(company, [ids.r3]);
    expect(delays[ids.r3]).toMatchObject({
      invoice_id: ids.r3,
      delay_probability: expected.delay_probability.toFixed(4),
      predicted_delay_days: expected.predicted_delay_days,
      model_version: expected.model_version,
      explanation: expected.explanation,
    });
  });

  it("re-scoring upserts (one row per invoice) and keeps a reviewed flag", async () => {
    await scoreInvoice(ids.r3, company);
    await reviewDuplicateFlag(company, ids.r3, "false_positive");
    await scoreInvoice(ids.r3, company);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM duplicate_flags WHERE invoice_id = ${ids.r3}`;
    const [{ m }] = await sql`SELECT count(*)::int AS m FROM delay_predictions WHERE invoice_id = ${ids.r3}`;
    expect([n, m]).toEqual([1, 1]);
    expect((await getDuplicateFlags(company, [ids.r3]))[ids.r3].reviewed_status).toBe("false_positive");
  });

  it("payables: no delay prediction; different number -> no flag; unsaved exact copy -> checkDuplicate match", async () => {
    const res = await scoreInvoice(ids.p2, company);
    expect(res).toMatchObject({ duplicate: null, delay_prediction: null, rescored_open_invoices: [] });
    expect(await getDelayPredictions(company, [ids.p2])).toEqual({});
    expect(await getDuplicateFlags(company, [ids.p2])).toEqual({});
    const chk = await checkDuplicate(company, {
      direction: "payable", vendorId: vendor, invoiceNumber: "BILL-77", amount: "999.99", taxAmount: 0,
      invoiceDate: "2026-05-01", department: "Facilities",
    });
    expect(chk).toMatchObject({ isDuplicate: true, matchedInvoiceId: ids.p1, method: "ml" });
  });

  it("removes an unreviewed flag once the invoice no longer matches; ignores > 60-day gaps", async () => {
    expect((await scoreInvoice(ids.r5, company))!.duplicate).toBeNull(); // identical but 61 days later
    expect((await scoreInvoice(ids.r4, company))!.duplicate!.matched_invoice_id).toBe(ids.r2);
    expect(Object.keys(await getDuplicateFlags(company, [ids.r4]))).toEqual([ids.r4]);

    await sql`UPDATE invoices SET amount = 801.00 WHERE id = ${ids.r4} AND company_id = ${company}`;
    expect((await scoreInvoice(ids.r4, company))!.duplicate).toBeNull();
    expect(await getDuplicateFlags(company, [ids.r4])).toEqual({});
  });

  it("payment-status change re-scores the customer's other open invoices with the new history", async () => {
    await scoreInvoice(ids.r2, company);
    const before = (await getDelayPredictions(company, [ids.r2]))[ids.r2];

    await sql`UPDATE invoices SET payment_status = 'paid' WHERE id = ${ids.r1} AND company_id = ${company}`;
    await sql`INSERT INTO payments (invoice_id, company_id, paid_at, amount_paid)
              VALUES (${ids.r1}, ${company}, '2026-09-01T00:00:00Z', 64099.37)`;
    const res = await scoreInvoice(ids.r1, company, { paymentStatusChanged: true });
    expect(res!.rescored_open_invoices.sort()).toEqual([ids.r2, ids.r3, ids.r4, ids.r5].sort());

    const newHistory = [...history, { due_date: "2026-07-10", paid_at: "2026-09-01T00:00:00.000Z" }];
    const expected = predictDelay(
      { amount: "800.00", tax_amount: "144.00", department: "IT", invoice_date: "2026-06-12", direction: "receivable" },
      newHistory,
    );
    const after = (await getDelayPredictions(company, [ids.r2]))[ids.r2];
    expect(Number(after.delay_probability)).toBe(expected.delay_probability);
    expect(after.explanation).toEqual(expected.explanation);
    expect(after.explanation).not.toEqual(before.explanation); // on-time rate moved 1/3 -> 1/4
  });

  it("is company-scoped", async () => {
    expect(await scoreInvoice(ids.r3, otherCompany)).toBeNull();
    expect(await getDuplicateFlags(otherCompany, [ids.r3])).toEqual({});
    expect(await getDelayPredictions(otherCompany, [ids.r3, ids.r2])).toEqual({});
    await reviewDuplicateFlag(otherCompany, ids.r3, "confirmed_duplicate");
    expect((await getDuplicateFlags(company, [ids.r3]))[ids.r3].reviewed_status).toBe("false_positive");
    // the other company's identical invoice has no sibling in its own company
    expect((await scoreInvoice(ids.foreign, otherCompany))!.duplicate).toBeNull();
  });

  it("checkDuplicate (no write) finds a match for an unsaved copy", async () => {
    const res = await checkDuplicate(company, {
      direction: "receivable", customerId: customer, invoiceNumber: "INV-2026-0101",
      amount: 800, taxAmount: 144, invoiceDate: "2026-06-12", department: "IT",
    });
    expect(res).toMatchObject({ isDuplicate: true, matchedInvoiceId: ids.r2, method: "ml" });
    const none = await checkDuplicate(company, {
      direction: "receivable", customerId: customer, invoiceNumber: "INV-NEW", amount: 5, invoiceDate: "2026-06-12",
    });
    expect(none).toMatchObject({ isDuplicate: false, matchedInvoiceId: null, reason: "no matching invoice for this vendor" });
  });
});
