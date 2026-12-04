/**
 * Invoice reads in SQL, returning rows in the same nested snake_case shape
 * Hasura's INVOICE_SEL used to (vendor / customer / purchaseOrder objects,
 * approvals / payments arrays) so server/mappers.ts's mapInvoice is unchanged.
 * Every read is scoped to one company_id.
 */
import { sql } from "./db";
import { TODAY, iso } from "./mappers";

type Fragment = ReturnType<typeof sql>;

const and = (parts: Fragment[]): Fragment =>
  parts.reduce((acc, p) => sql`${acc} AND ${p}`);

/** The invoices-list filter (graphql InvoiceFilter) as a SQL condition on `i`. */
export function invoiceFilterSql(companyId: string, f: any): Fragment {
  const c: Fragment[] = [
    sql`i.company_id = ${companyId}`,
    // Default to payables so every AP screen is unchanged; AR screens pass RECEIVABLE.
    sql`i.direction = ${String(f?.direction ?? "PAYABLE").toLowerCase()}`,
  ];
  if (!f) return and(c);
  const today = iso(TODAY);
  if (f.vendorId) c.push(sql`i.vendor_id = ${f.vendorId}`);
  if (f.customerId) c.push(sql`i.customer_id = ${f.customerId}`);
  if (f.collectionStatus) c.push(sql`i.collection_status = ${String(f.collectionStatus).toLowerCase()}`);
  if (f.department) c.push(sql`i.department = ${f.department}`);
  if (f.source) c.push(sql`i.source = ${f.source}`);
  if (f.approvalStatus) c.push(sql`i.approval_status = ${String(f.approvalStatus).toLowerCase()}`);
  if (f.dateFrom) c.push(sql`i.invoice_date >= ${f.dateFrom}`);
  if (f.dateTo) c.push(sql`i.invoice_date <= ${f.dateTo}`);
  if (f.paymentStatus === "PAID") c.push(sql`i.payment_status = 'paid'`);
  if (f.paymentStatus === "OVERDUE") c.push(sql`i.payment_status <> 'paid' AND i.due_date < ${today}`);
  if (f.paymentStatus === "UNPAID") c.push(sql`i.payment_status <> 'paid' AND i.due_date >= ${today}`);
  if (f.q) {
    const like = `%${String(f.q).replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    c.push(sql`(i.invoice_number ILIKE ${like} OR v.name ILIKE ${like} OR cu.name ILIKE ${like})`);
  }
  return and(c);
}

/** ORDER BY for the invoices list — whitelisted columns only. */
export function invoiceOrderSql(sort: any): Fragment {
  const desc = sort?.dir === "DESC";
  const dir = desc ? "DESC" : "ASC";
  const col: Record<string, string> = {
    amount: "i.amount",
    vendor: "v.name",
    customer: "cu.name",
    collectionStatus: "i.collection_status",
    invoiceNumber: "i.invoice_number",
    invoiceDate: "i.invoice_date",
    department: "i.department",
    approvalStatus: "i.approval_status",
    paymentStatus: "i.payment_status",
    dueDate: "i.due_date",
  };
  if (sort?.field === "daysOverdue") {
    // more overdue == older due date, so invert
    return sql.unsafe(`i.due_date ${desc ? "ASC" : "DESC"}, i.id`) as unknown as Fragment;
  }
  if (sort?.field === "delayProbability") {
    return sql.unsafe(`dp.delay_probability ${dir} NULLS LAST, i.id`) as unknown as Fragment;
  }
  return sql.unsafe(`${col[sort?.field] ?? "i.due_date"} ${dir}, i.id`) as unknown as Fragment;
}

/** Nested columns selected for every invoice (Hasura's old INVOICE_SEL). */
const INVOICE_COLUMNS = sql`
  i.id, i.company_id, i.invoice_number, i.description, i.extracted_text, i.direction, i.collection_status,
  i.invoice_date, i.due_date, i.amount, i.tax_amount, i.department,
  i.approval_status, i.payment_status, i.source, i.template,
  (SELECT row_to_json(x) FROM (SELECT id, name, tax_id, payment_terms_days FROM vendors WHERE id = i.vendor_id) x) AS vendor,
  (SELECT row_to_json(x) FROM (SELECT id, name, tax_id, payment_terms_days, email, credit_limit
                               FROM customers WHERE id = i.customer_id) x) AS customer,
  (SELECT row_to_json(x) FROM (
     SELECT po.id, po.po_number, po.amount, po.status, po.department,
            (SELECT row_to_json(y) FROM (SELECT id, name, tax_id, payment_terms_days FROM vendors WHERE id = po.vendor_id) y) AS vendor
     FROM purchase_orders po WHERE po.id = i.po_id) x) AS "purchaseOrder",
  COALESCE((SELECT json_agg(x ORDER BY x.acted_at NULLS LAST)
            FROM (SELECT id, approver, level, status, acted_at FROM approvals WHERE invoice_id = i.id) x), '[]') AS approvals,
  COALESCE((SELECT json_agg(x ORDER BY x.paid_at NULLS LAST)
            FROM (SELECT id, paid_at, amount_paid FROM payments WHERE invoice_id = i.id) x), '[]') AS payments
`;

const FROM = sql`
  FROM invoices i
  LEFT JOIN vendors v ON v.id = i.vendor_id
  LEFT JOIN customers cu ON cu.id = i.customer_id
  LEFT JOIN delay_predictions dp ON dp.invoice_id = i.id
`;

export async function queryInvoices(where: Fragment, order: Fragment, limit: number, offset: number) {
  const [rows, [{ count }]] = await Promise.all([
    sql`SELECT ${INVOICE_COLUMNS} ${FROM} WHERE ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
    sql`SELECT count(*)::int AS count ${FROM} WHERE ${where}`,
  ]);
  return { rows: [...rows], total: count as number };
}

/** One invoice (any direction) of this company, or null. */
export async function loadInvoice(companyId: string, id: string) {
  const [row] = await sql`SELECT ${INVOICE_COLUMNS} ${FROM} WHERE i.company_id = ${companyId} AND i.id = ${id}`;
  return row ?? null;
}

/** Several invoices of this company by id (order not guaranteed). */
export async function loadInvoicesByIds(companyId: string, ids: string[]) {
  if (!ids.length) return [];
  const rows = await sql`SELECT ${INVOICE_COLUMNS} ${FROM} WHERE i.company_id = ${companyId} AND i.id IN ${sql(ids)}`;
  return [...rows];
}

/** vendors / customers with their invoices' payment summary (for vendorStats/customerStats). */
export async function partiesWithInvoices(kind: "vendors" | "customers", companyId: string, id?: string) {
  const col = kind === "vendors" ? sql`vendor_id` : sql`customer_id`;
  const extra = kind === "customers" ? sql`, p.email, p.credit_limit, p.gstin, p.address, p.state` : sql`, p.email`;
  const rows = await sql`
    SELECT p.id, p.name, p.tax_id, p.payment_terms_days ${extra},
      COALESCE((SELECT json_agg(json_build_object(
          'amount', i.amount, 'tax_amount', i.tax_amount, 'payment_status', i.payment_status,
          'due_date', i.due_date,
          'payments', COALESCE((SELECT json_agg(json_build_object('paid_at', pa.paid_at) ORDER BY pa.paid_at NULLS LAST)
                                FROM payments pa WHERE pa.invoice_id = i.id), '[]')))
        FROM invoices i WHERE i.${col} = p.id AND i.company_id = ${companyId}), '[]') AS invoices
    FROM ${sql(kind)} p
    WHERE p.company_id = ${companyId} ${id ? sql`AND p.id = ${id}` : sql``}
    ORDER BY p.name`;
  return [...rows];
}
