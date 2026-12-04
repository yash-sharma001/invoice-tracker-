/**
 * Resolvers for the frontend's GraphQL contract (graphql/schema.graphql),
 * backed by plain SQL on one Postgres (server/db.ts). Every query and write is
 * scoped to the session's company_id explicitly — there is no row-level
 * security underneath, so never add a query here without that filter.
 * Field names / enums / computed values are translated so no component,
 * operation, or codegen output has to change.
 */
import { GraphQLError } from "graphql";
import { sql } from "./db";
import { safeImageSrc } from "../lib/pdf/render";
import { requireRole, myCompanyId, currentClaims } from "./auth";
import {
  TODAY, iso, dayDiff, round, num, cleanEmail,
  mapReviewQueueItem, mapDemoRequest,
  mapVendor, mapCompanySettings, mapCustomer, mapInvoice,
  vendorStats, customerStats,
} from "./mappers";
import {
  invoiceFilterSql, invoiceOrderSql, queryInvoices, loadInvoice, loadInvoicesByIds, partiesWithInvoices,
} from "./queryBuilders";
import { toInsert, insertInvoice, importInvoicesRows } from "./csvImport";
import { generateAndSendInvoiceImpl, resendInvoiceImpl } from "./invoiceSend";
import { attachPredictions, delayPredictionsById } from "./predictions";
import { sendPaymentReceipt } from "./notifications";
import * as ml from "./ml";
import * as ask from "./ask";

function requireCompanyId(): string {
  const id = myCompanyId();
  if (!id) throw new GraphQLError("Sign in to continue.", { extensions: { code: "UNAUTHENTICATED" } });
  return id;
}

const actor = () => currentClaims()?.user ?? "unknown";

/** Score invoices with the duplicate / delay models; never fails the caller. */
async function score(companyId: string, ids: string[], opts?: { paymentStatusChanged?: boolean }) {
  for (const id of ids) {
    try {
      await ml.scoreInvoice(id, companyId, opts);
    } catch (err) {
      console.error("ml scoring failed for invoice", id, err);
    }
  }
}

async function oneInvoice(companyId: string, id: string) {
  const row = await loadInvoice(companyId, id);
  if (!row) return null;
  const [mapped] = await attachPredictions([mapInvoice(row)], companyId);
  return mapped;
}

const COMPANY_COLS = sql`
  name, aliases, signature_data_url, logo_data_url, gstin, pan, address, state,
  bank_account_name, bank_name, bank_account_number, bank_ifsc, bank_swift, digest_emails`;

async function updateCompany(companyId: string, set: Record<string, unknown>) {
  const [row] = await sql`UPDATE companies SET ${sql(set as any)} WHERE id = ${companyId} RETURNING ${COMPANY_COLS}`;
  return mapCompanySettings(row);
}

const CUSTOMER_COLS = sql`id, name, tax_id, payment_terms_days, email, credit_limit, gstin, address, state`;

/** SUM(amount + tax_amount) over the invoices matching `cond`. */
const grossWhere = (cond: ReturnType<typeof sql>) =>
  sql`COALESCE(SUM(amount + COALESCE(tax_amount, 0)) FILTER (WHERE ${cond}), 0)`;

const notFound = (what: string) => new Error(`${what} not found`);

export const resolvers = {
  Query: {
    async dashboardStats(_: unknown, { vendorId }: { vendorId?: string | null }) {
      const companyId = requireCompanyId();
      const today = iso(TODAY);
      const cutoff = iso(new Date(TODAY.getTime() - 30 * 86_400_000));
      const vScope = vendorId ? sql`AND vendor_id = ${vendorId}` : sql``;
      const [s] = await sql`
        SELECT
          count(*) FILTER (WHERE approval_status = 'pending')::int AS pending_count,
          ${grossWhere(sql`approval_status = 'pending'`)} AS pending_amount,
          count(*) FILTER (WHERE payment_status <> 'paid' AND due_date < ${today})::int AS overdue_count,
          ${grossWhere(sql`payment_status <> 'paid' AND due_date < ${today}`)} AS overdue_amount,
          ${grossWhere(sql`payment_status <> 'paid'`)} AS exposure,
          count(*) FILTER (WHERE approval_status = 'approved' AND payment_status <> 'paid')::int AS approved_unpaid_count,
          ${grossWhere(sql`approval_status = 'approved' AND payment_status <> 'paid'`)} AS approved_unpaid_amount,
          count(*) FILTER (WHERE approval_status = 'rejected')::int AS rejected_count
        FROM invoices WHERE company_id = ${companyId} AND direction = 'payable' ${vScope}`;
      const [paid] = await sql`
        SELECT count(*)::int AS n, COALESCE(SUM(p.amount_paid), 0) AS total
        FROM payments p JOIN invoices i ON i.id = p.invoice_id
        WHERE i.company_id = ${companyId} AND i.direction = 'payable' AND p.paid_at >= ${cutoff}
          ${vendorId ? sql`AND i.vendor_id = ${vendorId}` : sql``}`;
      const [avg] = await sql`
        SELECT AVG(d)::float AS avg FROM (
          SELECT (SELECT MIN(p.paid_at)::date FROM payments p WHERE p.invoice_id = i.id) - i.invoice_date AS d
          FROM invoices i
          WHERE i.company_id = ${companyId} AND i.direction = 'payable' AND i.payment_status = 'paid'
            ${vendorId ? sql`AND i.vendor_id = ${vendorId}` : sql``}
          LIMIT 500) t
        WHERE d >= 0`;
      return {
        pendingCount: s.pending_count,
        pendingAmount: round(num(s.pending_amount)),
        overdueCount: s.overdue_count,
        overdueAmount: round(num(s.overdue_amount)),
        vendorExposureTotal: round(num(s.exposure)),
        approvedUnpaidCount: s.approved_unpaid_count,
        approvedUnpaidAmount: round(num(s.approved_unpaid_amount)),
        paidLast30Count: paid.n,
        paidLast30Amount: round(num(paid.total)),
        rejectedCount: s.rejected_count,
        avgDaysToPay: avg?.avg == null ? 0 : Math.round(avg.avg * 10) / 10,
      };
    },

    async invoices(_: unknown, { filter, sort, page = 1, pageSize = 25 }: any) {
      const companyId = requireCompanyId();
      const size = Math.min(Math.max(1, Number(pageSize) || 25), 500);
      const { rows: raw, total } = await queryInvoices(
        invoiceFilterSql(companyId, filter),
        invoiceOrderSql(sort),
        size,
        (Math.max(1, page) - 1) * size,
      );
      let rows = raw.map(mapInvoice);
      // amount sort is on base amount in SQL; refine by amount+tax here
      if (sort?.field === "amount") {
        const s = sort.dir === "DESC" ? -1 : 1;
        rows = [...rows].sort((a: any, b: any) => s * (a.amount + a.taxAmount - b.amount - b.taxAmount));
      }
      rows = await attachPredictions(rows, companyId);
      return { rows, total, page, pageSize: size };
    },

    async invoice(_: unknown, { id }: { id: string }) {
      return oneInvoice(requireCompanyId(), id);
    },

    async invoiceSummary(_: unknown, { id }: { id: string }) {
      return ask.summarizeInvoice(id, requireCompanyId());
    },

    async vendors() {
      return (await partiesWithInvoices("vendors", requireCompanyId())).map(vendorStats);
    },

    async vendor(_: unknown, { id }: { id: string }) {
      const [v] = await partiesWithInvoices("vendors", requireCompanyId(), id);
      return v ? vendorStats(v) : null;
    },

    async vendorExposure(_: unknown, { vendorId }: { vendorId?: string | null }) {
      const companyId = requireCompanyId();
      const rows = await sql`
        SELECT v.id, v.name,
          COALESCE((SELECT SUM(i.amount + COALESCE(i.tax_amount, 0)) FROM invoices i
                    WHERE i.vendor_id = v.id AND i.company_id = ${companyId} AND i.payment_status <> 'paid'), 0) AS outstanding
        FROM vendors v WHERE v.company_id = ${companyId} ${vendorId ? sql`AND v.id = ${vendorId}` : sql``}`;
      return rows
        .map((v: any) => ({ vendorId: v.id, vendorName: v.name, outstanding: round(num(v.outstanding)) }))
        .sort((a: any, b: any) => b.outstanding - a.outstanding);
    },

    async customers() {
      return (await partiesWithInvoices("customers", requireCompanyId())).map(customerStats);
    },

    async customer(_: unknown, { id }: { id: string }) {
      const [c] = await partiesWithInvoices("customers", requireCompanyId(), id);
      return c ? customerStats(c) : null;
    },

    async customerExposure(_: unknown, { customerId }: { customerId?: string | null }) {
      const companyId = requireCompanyId();
      const rows = await sql`
        SELECT c.id, c.name,
          COALESCE((SELECT SUM(i.amount + COALESCE(i.tax_amount, 0)) FROM invoices i
                    WHERE i.customer_id = c.id AND i.company_id = ${companyId} AND i.payment_status <> 'paid'), 0) AS outstanding
        FROM customers c WHERE c.company_id = ${companyId} ${customerId ? sql`AND c.id = ${customerId}` : sql``}`;
      return rows
        .map((c: any) => ({ customerId: c.id, customerName: c.name, outstanding: round(num(c.outstanding)) }))
        .sort((a: any, b: any) => b.outstanding - a.outstanding);
    },

    async inflowStats(_: unknown, { customerId }: { customerId?: string | null }) {
      const companyId = requireCompanyId();
      const today = iso(TODAY);
      const cutoff = iso(new Date(TODAY.getTime() - 30 * 86_400_000));
      const cScope = customerId ? sql`AND customer_id = ${customerId}` : sql``;
      const [s] = await sql`
        SELECT
          count(*) FILTER (WHERE payment_status <> 'paid')::int AS outstanding_count,
          ${grossWhere(sql`payment_status <> 'paid'`)} AS outstanding_amount,
          count(*) FILTER (WHERE payment_status <> 'paid' AND due_date < ${today})::int AS overdue_count,
          ${grossWhere(sql`payment_status <> 'paid' AND due_date < ${today}`)} AS overdue_amount,
          count(*) FILTER (WHERE collection_status = 'draft')::int AS draft_count,
          count(*) FILTER (WHERE collection_status = 'disputed')::int AS disputed_count
        FROM invoices WHERE company_id = ${companyId} AND direction = 'receivable' ${cScope}`;
      const collected = await sql`
        SELECT i.invoice_date, i.amount, i.tax_amount,
               (SELECT MIN(p.paid_at) FROM payments p WHERE p.invoice_id = i.id) AS paid_at
        FROM invoices i
        WHERE i.company_id = ${companyId} AND i.direction = 'receivable' AND i.payment_status = 'paid'
          ${customerId ? sql`AND i.customer_id = ${customerId}` : sql``}
        LIMIT 500`;
      const settled = collected
        .filter((i: any) => i.paid_at)
        .map((i: any) => ({
          toCollect: dayDiff(i.paid_at, i.invoice_date),
          gross: num(i.amount) + num(i.tax_amount),
          recent: i.paid_at >= cutoff,
        }));
      const daysToCollect = settled.map((c) => c.toCollect).filter((n) => n >= 0);
      const recent = settled.filter((c) => c.recent);
      const avg = (xs: number[]) =>
        xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null;
      return {
        outstandingCount: s.outstanding_count,
        outstandingAmount: round(num(s.outstanding_amount)),
        overdueCount: s.overdue_count,
        overdueAmount: round(num(s.overdue_amount)),
        draftCount: s.draft_count,
        disputedCount: s.disputed_count,
        settledLast30Count: recent.length,
        settledLast30Amount: round(recent.reduce((t, c) => t + c.gross, 0)),
        avgDaysToCollect: avg(daysToCollect),
        dso: avg(daysToCollect), // mean days-to-collect as DSO proxy
      };
    },

    async cashForecast() {
      // Predicted cash-move date = due_date + predicted_delay_days (0 if no model row).
      const companyId = requireCompanyId();
      const rows = await sql`
        SELECT id, direction, due_date, amount, tax_amount FROM invoices
        WHERE company_id = ${companyId} AND payment_status <> 'paid' LIMIT 2000`;
      const delays = await delayPredictionsById(companyId, rows.map((r: any) => r.id));
      const buckets = ["0–7 days", "8–14 days", "15–30 days", "30+ days"].map((label) => ({
        label, inflow: 0, outflow: 0, net: 0,
      }));
      const edges = [7, 14, 30, Infinity];
      for (const row of rows as any[]) {
        const g = num(row.amount) + num(row.tax_amount);
        const delay = num(delays[row.id]?.predicted_delay_days);
        const days = dayDiff(iso(new Date(new Date(row.due_date).getTime() + delay * 86_400_000)), iso(TODAY));
        const idx = edges.findIndex((e) => days <= e);
        const b = buckets[idx < 0 ? buckets.length - 1 : idx];
        if (row.direction === "receivable") b.inflow += g;
        else b.outflow += g;
      }
      let netTotal = 0;
      for (const b of buckets) {
        b.inflow = round(b.inflow);
        b.outflow = round(b.outflow);
        b.net = round(b.inflow - b.outflow);
        netTotal += b.net;
      }
      return { buckets, netTotal: round(netTotal) };
    },

    async ask(_: unknown, { prompt }: { prompt: string }) {
      const companyId = requireCompanyId();
      let text = "The assistant is unavailable right now.";
      let ids: string[] = [];
      try {
        const r = await ask.askAssistant(prompt, companyId);
        text = r.answer ?? text;
        ids = r.invoice_ids ?? [];
      } catch (err) {
        console.error("ask failed", err);
        return { text, invoices: [] };
      }
      const invoices = ids.length
        ? await attachPredictions((await loadInvoicesByIds(companyId, ids)).map(mapInvoice), companyId)
        : [];
      return { text, invoices };
    },

    async companySettings() {
      requireRole("finance_user", "admin");
      const [row] = await sql`SELECT ${COMPANY_COLS} FROM companies WHERE id = ${requireCompanyId()}`;
      return mapCompanySettings(row);
    },

    async mlModelStatus() {
      requireRole("admin");
      return ml.modelStatus();
    },

    // Drift monitoring / retraining ran in the separate ML service; the lite
    // build ships fixed, pre-trained models instead.
    async mlDriftStatus() {
      requireRole("admin");
      return [];
    },

    async mlRetrainHistory() {
      requireRole("admin");
      return [];
    },

    async reviewQueue(_: unknown, { status }: { status?: string | null }) {
      requireRole("finance_user", "admin");
      const rows = await sql`
        SELECT id, status, issues, created_at, invoice_draft FROM review_queue
        WHERE company_id = ${requireCompanyId()} AND status = ${status ?? "pending"}
        ORDER BY created_at DESC`;
      return rows.map(mapReviewQueueItem);
    },

    async demoRequests(_: unknown, { limit }: { limit?: number | null }) {
      requireRole("super_admin");
      const rows = await sql`
        SELECT id, company_name, contact_name, work_email, company_size, message, created_at
        FROM demo_requests ORDER BY created_at DESC LIMIT ${Math.min(limit ?? 20, 500)}`;
      return rows.map(mapDemoRequest);
    },
  },

  Mutation: {
    async approveInvoices(_: unknown, { ids }: { ids: string[] }) {
      requireRole("approver", "admin");
      const companyId = requireCompanyId();
      if (!ids?.length) return [];
      const who = actor();
      const updated = await sql.begin(async (tx: any) => {
        const rows = await tx`
          UPDATE invoices SET approval_status = 'approved'
          WHERE company_id = ${companyId} AND id IN ${tx(ids)} AND approval_status = 'pending'
          RETURNING id`;
        const changed = rows.map((r: any) => r.id as string);
        if (changed.length) {
          await tx`INSERT INTO approvals ${tx(
            changed.map((id: string) => ({
              invoice_id: id, approver: who, level: 1, status: "approved",
              acted_at: new Date().toISOString(), company_id: companyId,
            })),
          )}`;
        }
        return changed;
      });
      return (await loadInvoicesByIds(companyId, updated)).map(mapInvoice);
    },

    async setApproval(_: unknown, { id, status }: { id: string; status: string; note?: string | null }) {
      requireRole("approver", "admin");
      const s = status.toLowerCase();
      if (!["pending", "approved", "rejected"].includes(s)) throw new Error(`Unknown approval status: ${status}`);
      const companyId = requireCompanyId();
      const who = actor();
      const ok = await sql.begin(async (tx: any) => {
        const rows = await tx`
          UPDATE invoices SET approval_status = ${s} WHERE id = ${id} AND company_id = ${companyId} RETURNING id`;
        if (!rows.length) return false;
        await tx`INSERT INTO approvals ${tx({
          invoice_id: id, approver: who, level: 1, status: s,
          acted_at: new Date().toISOString(), company_id: companyId,
        })}`;
        return true;
      });
      if (!ok) throw notFound("Invoice");
      return mapInvoice(await loadInvoice(companyId, id));
    },

    async reviewDuplicate(_: unknown, { invoiceId, status }: { invoiceId: string; status: string }) {
      requireRole("finance_user", "approver", "admin");
      const companyId = requireCompanyId();
      if (!(await loadInvoice(companyId, invoiceId))) throw notFound("Invoice");
      await ml.reviewDuplicateFlag(companyId, invoiceId, status);
      return oneInvoice(companyId, invoiceId);
    },

    async recordPayment(
      _: unknown,
      { invoiceId, paidAt, amountPaid }: { invoiceId: string; paidAt: string; amountPaid: number },
    ) {
      requireRole("finance_user", "admin");
      const companyId = requireCompanyId();
      // A payable can only be paid once approval has cleared. A receivable has no
      // approval step — recording a receipt is always allowed.
      const [inv] = await sql`
        SELECT i.approval_status, i.direction, i.invoice_number, c.name AS customer_name, c.email AS customer_email
        FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
        WHERE i.id = ${invoiceId} AND i.company_id = ${companyId}`;
      if (!inv) throw notFound("Invoice");
      const isReceivable = inv.direction === "receivable";
      if (!isReceivable && inv.approval_status !== "approved") {
        throw new Error(
          inv.approval_status === "rejected"
            ? "This invoice was rejected and can't be paid."
            : "This invoice isn't approved yet — it can't be paid until approval completes.",
        );
      }
      const amount = Number(amountPaid);
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a payment amount above zero");
      const p = await sql.begin(async (tx: any) => {
        const [row] = await tx`
          INSERT INTO payments ${tx({ invoice_id: invoiceId, paid_at: paidAt, amount_paid: amount, company_id: companyId })}
          RETURNING id, paid_at, amount_paid`;
        await tx`
          UPDATE invoices SET payment_status = 'paid'
            ${isReceivable ? tx`, collection_status = 'settled'` : tx``}
          WHERE id = ${invoiceId} AND company_id = ${companyId}`;
        return row;
      });
      await score(companyId, [invoiceId], { paymentStatusChanged: true });

      if (isReceivable && inv.customer_email) {
        // Best-effort receipt — never fails the payment itself.
        await sendPaymentReceipt({
          customerEmail: inv.customer_email,
          customerName: inv.customer_name,
          invoiceNumber: inv.invoice_number,
          amount,
          paidAt,
        }).catch(() => false);
      }
      return { id: p.id, paidAt: p.paid_at, amountPaid: num(p.amount_paid) };
    },

    async createInvoice(_: unknown, { input }: { input: any }) {
      requireRole("finance_user"); // invoice entry is finance_user's job, not admin's
      const companyId = requireCompanyId();
      const o: any = toInsert(input);
      const isReceivable = o.direction === "receivable";
      const partyId = isReceivable ? o.customer_id : o.vendor_id;
      const [party] = isReceivable
        ? await sql`SELECT id FROM customers WHERE id = ${partyId} AND company_id = ${companyId}`
        : await sql`SELECT id FROM vendors WHERE id = ${partyId} AND company_id = ${companyId}`;
      if (!party) throw notFound(isReceivable ? "Customer" : "Vendor");
      if (o.po_id) {
        const [po] = await sql`SELECT id FROM purchase_orders WHERE id = ${o.po_id} AND company_id = ${companyId}`;
        if (!po) throw notFound("Purchase order");
      }
      const [dup] = await sql`
        SELECT 1 FROM invoices
        WHERE company_id = ${companyId} AND invoice_number = ${o.invoice_number}
          AND ${isReceivable ? sql`customer_id` : sql`vendor_id`} = ${partyId}
        LIMIT 1`;
      if (dup) {
        throw new Error(
          `Invoice "${o.invoice_number}" already exists for this ${isReceivable ? "customer" : "vendor"} — duplicate not added.`,
        );
      }
      const id = await insertInvoice(companyId, { ...o, created_by: actor() });
      await score(companyId, [id]);
      return mapInvoice(await loadInvoice(companyId, id));
    },

    async generateAndSendInvoice(_: unknown, { input }: { input: any }) {
      requireRole("finance_user", "admin");
      const companyId = requireCompanyId();
      const row = await generateAndSendInvoiceImpl(companyId, input);
      if (row) await score(companyId, [row.id]);
      return mapInvoice(row);
    },

    async resendInvoice(_: unknown, { id }: { id: string }) {
      requireRole("finance_user", "admin");
      return resendInvoiceImpl(requireCompanyId(), id);
    },

    async deleteInvoice(_: unknown, { id }: { id: string }) {
      requireRole("finance_user", "admin");
      const companyId = requireCompanyId();
      const deleted = await sql.begin(async (tx: any) => {
        const [inv] = await tx`SELECT id FROM invoices WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE`;
        if (!inv) return false;
        // Child rows first (their FKs don't cascade); flags that point AT this
        // invoice as the "matched" one go too.
        await tx`DELETE FROM duplicate_flags WHERE company_id = ${companyId} AND (invoice_id = ${id} OR matched_invoice_id = ${id})`;
        await tx`DELETE FROM delay_predictions WHERE company_id = ${companyId} AND invoice_id = ${id}`;
        await tx`DELETE FROM approvals WHERE company_id = ${companyId} AND invoice_id = ${id}`;
        await tx`DELETE FROM payments WHERE company_id = ${companyId} AND invoice_id = ${id}`;
        await tx`DELETE FROM invoice_line_items WHERE company_id = ${companyId} AND invoice_id = ${id}`;
        await tx`DELETE FROM invoices WHERE id = ${id} AND company_id = ${companyId}`;
        return true;
      });
      if (!deleted) throw notFound("Invoice");
      return true;
    },

    async createVendor(
      _: unknown,
      { name, taxId, paymentTermsDays, email }: {
        name: string; taxId?: string | null; paymentTermsDays?: number | null; email?: string | null;
      },
    ) {
      requireRole("finance_user", "admin");
      const companyId = requireCompanyId();
      const clean = String(name ?? "").trim();
      if (!clean) throw new Error("Vendor name is required");
      const [row] = await sql`
        INSERT INTO vendors ${sql({
          company_id: companyId,
          name: clean,
          tax_id: (taxId ?? "").trim() || null,
          payment_terms_days: paymentTermsDays ?? 30,
          email: cleanEmail(email),
        })}
        RETURNING id, name, tax_id, payment_terms_days, email`;
      return mapVendor(row);
    },

    async updateVendorEmail(_: unknown, { id, email }: { id: string; email?: string | null }) {
      requireRole("admin");
      const [row] = await sql`
        UPDATE vendors SET email = ${cleanEmail(email)} WHERE id = ${id} AND company_id = ${requireCompanyId()}
        RETURNING id, name, tax_id, payment_terms_days, email`;
      if (!row) throw notFound("Vendor");
      return mapVendor(row);
    },

    async createCustomer(
      _: unknown,
      { name, taxId, email, paymentTermsDays, creditLimit }: {
        name: string; taxId?: string | null; email?: string | null;
        paymentTermsDays?: number | null; creditLimit?: number | null;
      },
    ) {
      requireRole("finance_user", "admin");
      const companyId = requireCompanyId();
      const clean = String(name ?? "").trim();
      if (!clean) throw new Error("Customer name is required");
      const [row] = await sql`
        INSERT INTO customers ${sql({
          company_id: companyId,
          name: clean,
          tax_id: (taxId ?? "").trim() || null,
          payment_terms_days: paymentTermsDays ?? 30,
          email: cleanEmail(email),
          credit_limit: creditLimit == null ? null : Number(creditLimit),
        })}
        RETURNING ${CUSTOMER_COLS}`;
      return mapCustomer(row);
    },

    async updateCustomerEmail(_: unknown, { id, email }: { id: string; email?: string | null }) {
      requireRole("admin");
      const [row] = await sql`
        UPDATE customers SET email = ${cleanEmail(email)} WHERE id = ${id} AND company_id = ${requireCompanyId()}
        RETURNING ${CUSTOMER_COLS}`;
      if (!row) throw notFound("Customer");
      return mapCustomer(row);
    },

    async updateCustomerTaxDetails(
      _: unknown,
      { id, gstin, address, state }: { id: string; gstin?: string | null; address?: string | null; state?: string | null },
    ) {
      requireRole("finance_user", "admin");
      const [row] = await sql`
        UPDATE customers SET gstin = ${gstin?.trim() || null}, address = ${address?.trim() || null}, state = ${state?.trim() || null}
        WHERE id = ${id} AND company_id = ${requireCompanyId()}
        RETURNING ${CUSTOMER_COLS}`;
      if (!row) throw notFound("Customer");
      return mapCustomer(row);
    },

    async setCollectionStatus(_: unknown, { id, status }: { id: string; status: string }) {
      requireRole("finance_user", "admin");
      const companyId = requireCompanyId();
      const s = String(status).toLowerCase();
      if (!["draft", "sent", "disputed", "settled"].includes(s)) throw new Error(`Unknown collection status: ${status}`);
      const [row] = await sql`
        UPDATE invoices SET collection_status = ${s}
        WHERE id = ${id} AND company_id = ${companyId} AND direction = 'receivable' RETURNING id`;
      if (!row) throw notFound("Receivable");
      return mapInvoice(await loadInvoice(companyId, id));
    },

    async updateCompanySettings(
      _: unknown,
      { name, aliases, digestEmails }: { name: string; aliases: string[]; digestEmails?: string[] | null },
    ) {
      requireRole("admin");
      const clean = String(name ?? "").trim();
      if (!clean) throw new Error("Company name is required");
      const set: Record<string, unknown> = {
        name: clean,
        aliases: (aliases ?? []).map((a) => String(a).trim()).filter(Boolean),
      };
      if (digestEmails) {
        const emails = digestEmails.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
        const bad = emails.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
        if (bad) throw new Error(`"${bad}" is not a valid email address`);
        set.digest_emails = emails;
      }
      return updateCompany(requireCompanyId(), set);
    },

    async saveCompanySignature(_: unknown, { dataUrl }: { dataUrl: string }) {
      requireRole("finance_user", "admin");
      if (!safeImageSrc(dataUrl)) throw new Error("Signature must be an image data URL under 2MB");
      return updateCompany(requireCompanyId(), { signature_data_url: dataUrl });
    },

    async saveCompanyLogo(_: unknown, { dataUrl }: { dataUrl: string }) {
      requireRole("finance_user", "admin");
      if (!safeImageSrc(dataUrl)) throw new Error("Logo must be an image data URL under 2MB");
      return updateCompany(requireCompanyId(), { logo_data_url: dataUrl });
    },

    async updateCompanyTaxDetails(
      _: unknown,
      args: {
        gstin?: string | null; pan?: string | null; address?: string | null; state?: string | null;
        bankAccountName?: string | null; bankName?: string | null; bankAccountNumber?: string | null;
        bankIfsc?: string | null; bankSwift?: string | null;
      },
    ) {
      requireRole("finance_user", "admin");
      const clean = (v?: string | null) => (v?.trim() ? v.trim() : null);
      return updateCompany(requireCompanyId(), {
        gstin: clean(args.gstin),
        pan: clean(args.pan),
        address: clean(args.address),
        state: clean(args.state),
        bank_account_name: clean(args.bankAccountName),
        bank_name: clean(args.bankName),
        bank_account_number: clean(args.bankAccountNumber),
        bank_ifsc: clean(args.bankIfsc),
        bank_swift: clean(args.bankSwift),
      });
    },

    async setReviewQueueStatus(_: unknown, { id, status }: { id: string; status: string }) {
      requireRole("finance_user", "admin");
      const [row] = await sql`
        UPDATE review_queue SET status = ${String(status)}
        WHERE id = ${id} AND company_id = ${requireCompanyId()}
        RETURNING id, status, issues, created_at, invoice_draft`;
      if (!row) throw notFound("Review item");
      return mapReviewQueueItem(row);
    },

    async triggerDriftCheck() {
      requireRole("admin");
      throw new Error("Drift checks aren't available in this edition — the models are fixed and pre-trained.");
    },

    async triggerModelRetrain() {
      requireRole("admin");
      throw new Error("Retraining isn't available in this edition — the models are fixed and pre-trained.");
    },

    async deleteDemoRequest(_: unknown, { id }: { id: string }) {
      requireRole("super_admin");
      const rows = await sql`DELETE FROM demo_requests WHERE id = ${id} RETURNING id`;
      return rows.length > 0;
    },

    async importInvoices(_: unknown, { rows }: { rows: any[] }) {
      requireRole("finance_user"); // invoice import is finance_user's job, not admin's
      const companyId = requireCompanyId();
      const { ids, ...result } = await importInvoicesRows(companyId, rows ?? []);
      await score(companyId, ids);
      return result;
    },
  },
};
