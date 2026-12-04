/**
 * generateAndSendInvoice / resendInvoice business logic — PDF rendering +
 * email delivery. Takes `companyId` as a plain argument; the caller
 * (server/resolvers.ts) is responsible for requireRole/requireCompanyId.
 */
import { sql } from "./db";
import { round, num } from "./mappers";
import { sendInvoiceEmail } from "./notifications";
import { loadInvoice } from "./queryBuilders";
import {
  type CompanyBillingCtx,
  type CustomerBillingCtx,
  emptyCompanyBillingCtx,
  companyForPdf,
  customerForPdf,
  lineItemForPdf,
  lineItemInsertRow,
} from "./invoicePdfContext";

async function companyBilling(companyId: string): Promise<CompanyBillingCtx> {
  const [c] = await sql<CompanyBillingCtx[]>`
    SELECT name, gstin, pan, address, state, signature_data_url, logo_data_url,
           bank_account_name, bank_name, bank_account_number, bank_ifsc, bank_swift
    FROM companies WHERE id = ${companyId}`;
  return c ?? emptyCompanyBillingCtx();
}

const CUSTOMER_COLS = sql`name, email, gstin, tax_id, address, state`;

/** Creates the receivable + line items, renders the PDF and emails it. Returns the raw invoice row. */
export async function generateAndSendInvoiceImpl(companyId: string, input: any) {
  const template = ["classic", "modern", "minimal", "sidebar", "compact"].includes(input.template) ? input.template : "classic";
  const lineItems = (input.lineItems ?? []) as {
    description: string;
    note?: string | null;
    quantity: number;
    unitPrice: number;
    unit?: string | null;
    hsnSac?: string | null;
    gstRate?: number | null;
  }[];
  if (!lineItems.length) throw new Error("Add at least one line item");
  const subtotal = round(lineItems.reduce((sum: number, li) => sum + li.quantity * li.unitPrice, 0));

  const [customer] = await sql<CustomerBillingCtx[]>`
    SELECT ${CUSTOMER_COLS} FROM customers WHERE id = ${input.customerId} AND company_id = ${companyId}`;
  if (!customer) throw new Error("Customer not found");
  const company = await companyBilling(companyId);

  const { splitTax } = await import("../lib/pdf/gst");
  const gst = splitTax(
    lineItems.map((li) => ({ hsnSac: li.hsnSac ?? null, gstRate: li.gstRate ?? null, taxableValue: li.quantity * li.unitPrice })),
    company.state,
    customer.state,
  );
  const tax = gst.totalTax;
  const total = round(subtotal + tax);

  const invoiceId = await sql.begin(async (tx: any) => {
    const [inv] = await tx`
      INSERT INTO invoices ${tx({
        company_id: companyId,
        invoice_number: String(input.invoiceNumber),
        description: input.notes ? String(input.notes).trim() : null,
        direction: "receivable",
        customer_id: input.customerId,
        invoice_date: String(input.invoiceDate),
        due_date: String(input.dueDate),
        amount: subtotal,
        tax_amount: tax,
        department: "sales",
        source: "manual",
        collection_status: "sent",
        template,
        buyer_order_no: input.buyerOrderNo ? String(input.buyerOrderNo).trim() || null : null,
        ack_no: input.ackNo ? String(input.ackNo).trim() || null : null,
      })} RETURNING id`;
    const items = lineItems.map((li) => ({ ...lineItemInsertRow(li, inv.id), company_id: companyId }));
    await tx`INSERT INTO invoice_line_items ${tx(items)}`;
    return inv.id as string;
  });

  // Best-effort: the invoice is created and tracked either way, even if
  // rendering or sending the PDF fails.
  try {
    const { renderInvoicePdf } = await import("../lib/pdf/render");
    const pdf = await renderInvoicePdf({
      template,
      invoiceNumber: String(input.invoiceNumber),
      invoiceDate: String(input.invoiceDate),
      dueDate: String(input.dueDate),
      notes: input.notes ?? null,
      buyerOrderNo: input.buyerOrderNo ?? null,
      ackNo: input.ackNo ?? null,
      company: companyForPdf(company),
      customer: customerForPdf(customer),
      lineItems: lineItems.map(lineItemForPdf),
      subtotal,
      tax,
      total,
      signatureDataUrl: company.signature_data_url,
    });
    if (customer.email) {
      await sendInvoiceEmail({
        customerEmail: customer.email,
        customerName: customer.name,
        invoiceNumber: String(input.invoiceNumber),
        pdf,
      });
    }
  } catch (err) {
    console.error(`generateAndSendInvoice: PDF render/send failed for invoice ${input.invoiceNumber}`, err);
  }

  return loadInvoice(companyId, invoiceId);
}

export async function resendInvoiceImpl(companyId: string, id: string): Promise<boolean> {
  const [invoice] = await sql`
    SELECT invoice_number, invoice_date, due_date, description, amount, tax_amount, template,
           buyer_order_no, ack_no,
           (SELECT row_to_json(c) FROM (SELECT ${CUSTOMER_COLS} FROM customers WHERE id = i.customer_id) c) AS customer,
           COALESCE((SELECT json_agg(li) FROM (
             SELECT description, note, quantity, unit_price, unit, hsn_sac, gst_rate
             FROM invoice_line_items WHERE invoice_id = i.id) li), '[]') AS line_items
    FROM invoices i WHERE i.id = ${id} AND i.company_id = ${companyId}`;
  if (!invoice) throw new Error("Invoice not found");
  if (!invoice.template) throw new Error("This invoice wasn't generated with a template — nothing to resend.");
  const customer = invoice.customer as CustomerBillingCtx | null;
  if (!customer) throw new Error("This invoice has no customer to send to.");
  if (!customer.email) throw new Error("This customer has no email on file.");

  const subtotal = num(invoice.amount);
  const tax = num(invoice.tax_amount);
  const company = await companyBilling(companyId);

  const { renderInvoicePdf } = await import("../lib/pdf/render");
  const pdf = await renderInvoicePdf({
    template: invoice.template as any,
    invoiceNumber: invoice.invoice_number,
    invoiceDate: invoice.invoice_date,
    dueDate: invoice.due_date,
    notes: invoice.description,
    buyerOrderNo: invoice.buyer_order_no,
    ackNo: invoice.ack_no,
    company: companyForPdf(company),
    customer: customerForPdf(customer),
    lineItems: (invoice.line_items as any[]).map((li) =>
      lineItemForPdf({
        description: li.description,
        note: li.note,
        quantity: num(li.quantity),
        unitPrice: num(li.unit_price),
        unit: li.unit,
        hsnSac: li.hsn_sac,
        gstRate: li.gst_rate == null ? null : num(li.gst_rate),
      }),
    ),
    subtotal,
    tax,
    total: round(subtotal + tax),
    signatureDataUrl: company.signature_data_url,
  });

  // Synchronous on purpose — the boolean drives the "sent" toast in the UI.
  return sendInvoiceEmail({
    customerEmail: customer.email,
    customerName: customer.name,
    invoiceNumber: invoice.invoice_number,
    pdf,
  });
}
