/**
 * What the LLM (and the offline router) is allowed to query — port of
 * genai-service app/whitelist.py. Nothing outside this map reaches SQL: table,
 * column and relation names are only ever taken from here, values are always
 * bound parameters, and company_id is always forced by the builder.
 *
 * Additions vs the Python whitelist (the single database now has them):
 *   - invoices.direction / customer_id, a `customers` table and `customer` relation
 *   - virtual filter columns invoices.vendor_name / customer_name (match the
 *     joined party name) — the LLM can't know a party's row id and used to
 *     invent exactly these, which forced a degrade to the keyword router.
 */

export type ColType = "uuid" | "text" | "date" | "numeric" | "int";

export const TABLES: Record<string, Record<string, ColType>> = {
  invoices: {
    id: "uuid",
    invoice_number: "text",
    vendor_id: "uuid",
    customer_id: "uuid",
    direction: "text",
    invoice_date: "date",
    due_date: "date",
    amount: "numeric",
    tax_amount: "numeric",
    department: "text",
    approval_status: "text",
    payment_status: "text",
    source: "text",
  },
  vendors: { id: "uuid", name: "text", tax_id: "text", payment_terms_days: "int" },
  customers: { id: "uuid", name: "text", tax_id: "text", payment_terms_days: "int", credit_limit: "numeric" },
};

/** Filter-only columns that resolve through a join (table -> column -> [relation, relation column]). */
export const VIRTUAL_FILTERS: Record<string, Record<string, [string, string]>> = {
  invoices: { vendor_name: ["vendor", "name"], customer_name: ["customer", "name"] },
};

/** nested relationships the builder may include, and their allowed fields */
export const RELATIONS: Record<string, Record<string, { table: string; fk: string; fields: string[] }>> = {
  invoices: {
    vendor: { table: "vendors", fk: "vendor_id", fields: ["id", "name"] },
    customer: { table: "customers", fk: "customer_id", fields: ["id", "name"] },
  },
};

export const FILTER_OPS = new Set(["_eq", "_neq", "_gt", "_gte", "_lt", "_lte", "_in", "_like", "_ilike"]);
export const MAX_LIMIT = 100;

export class NotAllowed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotAllowed";
  }
}

export function checkTable(table: string): void {
  if (!Object.prototype.hasOwnProperty.call(TABLES, table)) throw new NotAllowed(`table '${table}' is not queryable`);
}

export function checkFields(table: string, fields: string[]): string[] {
  checkTable(table);
  const allowed = TABLES[table];
  const bad = fields.filter((f) => !Object.prototype.hasOwnProperty.call(allowed, f));
  if (bad.length) throw new NotAllowed(`fields not allowed on ${table}: ${bad.join(", ")}`);
  return fields.length ? fields : Object.keys(allowed);
}
