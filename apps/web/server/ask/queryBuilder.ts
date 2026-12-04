/**
 * Turn a *structured* spec (from the LLM tool call, or the offline keyword
 * router) into parameterized SQL against the whitelist — port of genai-service
 * app/query_builder.py, emitting SQL instead of GraphQL. Never builds a query
 * from free text: identifiers come only from the whitelist, every value is a
 * bound parameter, and `t.company_id = $1` is always the first condition.
 */
import { FILTER_OPS, MAX_LIMIT, NotAllowed, RELATIONS, TABLES, VIRTUAL_FILTERS, checkFields, type ColType } from "./whitelist";

export interface QuerySpec {
  table: string;
  fields?: string[];
  /** Hasura-style bool_exp: {"payment_status": {"_eq": "unpaid"}}; `_and: [...]` is flattened. */
  where?: Record<string, any>;
  /** {"due_date": "asc"} */
  order_by?: Record<string, string> | null;
  limit?: number;
  /** relationship names from RELATIONS */
  include?: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CMP: Record<string, string> = { _eq: "=", _neq: "<>", _gt: ">", _gte: ">=", _lt: "<", _lte: "<=" };
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function scalar(col: string, type: ColType, v: unknown): string | number {
  if (v === null || v === undefined || typeof v === "object") throw new NotAllowed(`bad value for '${col}'`);
  if (type === "uuid") {
    if (typeof v !== "string" || !UUID_RE.test(v)) throw new NotAllowed(`'${col}' needs a row id, got ${JSON.stringify(v)}`);
    return v;
  }
  if (type === "date") {
    const s = String(v).slice(0, 10);
    if (!DATE_RE.test(s)) throw new NotAllowed(`'${col}' needs a YYYY-MM-DD date`);
    return s;
  }
  if (type === "numeric" || type === "int") {
    const n = Number(v);
    if (typeof v === "boolean" || !Number.isFinite(n)) throw new NotAllowed(`'${col}' needs a number`);
    return n;
  }
  return String(v);
}

/** Flatten {_and: [a, b], c: ...} into [[col, cond], ...]; anything else non-column is rejected. */
function conditions(where: Record<string, any>): [string, any][] {
  const out: [string, any][] = [];
  for (const [k, v] of Object.entries(where ?? {})) {
    if (k === "_and" && Array.isArray(v)) {
      for (const sub of v) {
        if (!sub || typeof sub !== "object" || Array.isArray(sub)) throw new NotAllowed("bad _and clause");
        out.push(...conditions(sub));
      }
    } else out.push([k, v]);
  }
  return out;
}

export function build(spec: QuerySpec, companyId: string): { text: string; params: unknown[] } {
  const table = spec.table;
  const fields = checkFields(table, spec.fields ?? []);
  const cols = TABLES[table];
  const params: unknown[] = [companyId];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const joins = new Set<string>();
  const rels = RELATIONS[table] ?? {};

  // where
  const conds = ["t.company_id = $1"];
  for (const [col, cond] of conditions(spec.where ?? {})) {
    let ref: string;
    let type: ColType;
    const virt = VIRTUAL_FILTERS[table]?.[col];
    if (own(cols, col)) {
      ref = `t.${col}`;
      type = cols[col];
    } else if (virt) {
      joins.add(virt[0]);
      ref = `r_${virt[0]}.${virt[1]}`;
      type = "text";
    } else {
      throw new NotAllowed(`filter column '${col}' not allowed on ${table}`);
    }
    if (!cond || typeof cond !== "object" || Array.isArray(cond) || !Object.keys(cond).every((op) => FILTER_OPS.has(op))) {
      throw new NotAllowed(`bad filter on '${col}' (ops: ${[...FILTER_OPS].sort().join(", ")})`);
    }
    for (const [op, val] of Object.entries(cond as Record<string, unknown>)) {
      if (op === "_in") {
        if (!Array.isArray(val)) throw new NotAllowed(`_in on '${col}' needs a list`);
        conds.push(val.length ? `${ref} in (${val.map((x) => `${p(scalar(col, type, x))}::${type}`).join(", ")})` : "false");
      } else if (op === "_like" || op === "_ilike") {
        if (val === null || typeof val === "object") throw new NotAllowed(`bad value for '${col}'`);
        conds.push(`${ref}::text ${op === "_like" ? "like" : "ilike"} ${p(String(val))}`);
      } else {
        conds.push(`${ref} ${CMP[op]} ${p(scalar(col, type, val))}::${type}`);
      }
    }
  }

  // select
  const selection = fields.map((f) => `t.${f}`);
  if (table === "invoices" && !fields.includes("id")) selection.unshift("t.id"); // answers cite invoices by id
  for (const rel of spec.include ?? []) {
    const r = rels[rel];
    // Unlike where/fields (strict), an unknown relationship is just dropped:
    // models sometimes put a plain column name here; skipping it is harmless.
    if (!r) continue;
    joins.add(rel);
    const obj = r.fields.map((f) => `'${f}', r_${rel}.${f}`).join(", ");
    selection.push(`case when r_${rel}.id is null then null else json_build_object(${obj}) end as ${rel}`);
  }

  let order = "";
  if (spec.order_by) {
    const ob = Array.isArray(spec.order_by) ? spec.order_by[0] : spec.order_by;
    const first = ob && typeof ob === "object" ? Object.entries(ob)[0] : undefined;
    if (first) {
      const [col, dir] = first;
      if (!own(cols, col)) throw new NotAllowed(`order_by column '${col}' not allowed`);
      order = ` order by t.${col} ${String(dir).toLowerCase().startsWith("d") ? "desc" : "asc"} nulls last`;
    }
  }

  const n = Number(spec.limit ?? 25);
  if (!Number.isFinite(n)) throw new NotAllowed("limit must be a number");
  const limit = Math.max(1, Math.min(Math.trunc(n), MAX_LIMIT));

  const joinSql = [...joins]
    .map((rel) => {
      const r = rels[rel];
      return ` left join ${r.table} r_${rel} on r_${rel}.id = t.${r.fk} and r_${rel}.company_id = t.company_id`;
    })
    .join("");

  return {
    text: `select ${selection.join(", ")} from ${table} t${joinSql} where ${conds.join(" and ")}${order} limit ${limit}`,
    params,
  };
}

// ---- offline keyword router: question -> spec (no LLM) -----------------------

const STATUS_KEYWORDS: [string, string, string][] = [
  // order matters: "unpaid" contains "paid", so check it first
  ["unpaid", "payment_status", "unpaid"],
  ["not paid", "payment_status", "unpaid"],
  ["paid", "payment_status", "paid"],
  ["awaiting approval", "approval_status", "pending"],
  ["pending", "approval_status", "pending"],
  ["approved", "approval_status", "approved"],
  ["rejected", "approval_status", "rejected"],
];

export interface Party {
  id: string;
  name: string;
  kind: "vendor" | "customer";
}

/** Local-date YYYY-MM-DD (Python's date.today()). */
export function todayIso(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * `parties` (optional): this company's vendors + customers so "invoices from
 * <name>" can filter by id without an LLM. Unlike the Python router a party
 * match no longer returns early: it combines with the status/overdue filter
 * ("overdue invoices from Globex").
 */
export function routeOffline(question: string, parties: Party[] = [], today = todayIso()): { spec: QuerySpec; what: string } {
  const q = question.toLowerCase();
  // (the Python router only stripped commas, so "exposure to globex?" missed "globex")
  const words = new Set(q.replace(/[^\p{L}\p{N}&\s-]/gu, " ").split(/\s+/).filter(Boolean));

  // "invoices from <party>" — the full name or a distinctive first word
  let party: Party | null = null;
  for (const v of [...parties].sort((a, b) => (b.name?.length ?? 0) - (a.name?.length ?? 0))) {
    const nl = (v.name ?? "").toLowerCase();
    const first = nl.split(/\s+/)[0] ?? "";
    if (nl && (q.includes(nl) || (first.length >= 4 && words.has(first)))) {
      party = v;
      break;
    }
  }
  const partyWhere = party ? { [party.kind === "vendor" ? "vendor_id" : "customer_id"]: { _eq: party.id } } : {};
  const forParty = party ? ` for ${party.name}` : "";
  const include = ["vendor", "customer"];

  if (q.includes("overdue")) {
    // "overdue" is never a stored payment_status (only paid/unpaid) — it's
    // derived, same as the frontend's effectivePaymentStatus(): unpaid and past due.
    return {
      spec: {
        table: "invoices",
        where: { ...partyWhere, payment_status: { _neq: "paid" }, due_date: { _lt: today } },
        order_by: { due_date: "asc" },
        include,
        limit: 50,
      },
      what: `overdue invoices${forParty}, oldest due date first`,
    };
  }
  for (const [kw, col, val] of STATUS_KEYWORDS) {
    if (q.includes(kw)) {
      return {
        spec: { table: "invoices", where: { ...partyWhere, [col]: { _eq: val } }, order_by: { invoice_date: "desc" }, include, limit: 100 },
        what: `${val} invoices${forParty}`,
      };
    }
  }
  if (party) {
    return {
      spec: { table: "invoices", where: partyWhere, order_by: { invoice_date: "desc" }, include, limit: 100 },
      what: `invoices${forParty}`,
    };
  }
  if (q.includes("vendor")) return { spec: { table: "vendors", order_by: { name: "asc" }, limit: 50 }, what: "all vendors" };
  if (q.includes("customer")) return { spec: { table: "customers", order_by: { name: "asc" }, limit: 50 }, what: "all customers" };
  return {
    spec: { table: "invoices", order_by: { amount: "desc" }, include, limit: 10 },
    what: "the largest invoices by amount",
  };
}

/** LLM tool-call args -> QuerySpec. Throws on a malformed spec (caller degrades). */
export function specFromToolArgs(raw: string | Record<string, any>): QuerySpec {
  const d = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!d || typeof d.table !== "string") throw new Error("tool args missing 'table'");
  const limit = d.limit === undefined || d.limit === null ? 25 : Number.parseInt(String(d.limit), 10);
  if (Number.isNaN(limit)) throw new Error("tool args 'limit' is not an integer");
  return {
    table: d.table,
    fields: Array.isArray(d.fields) ? d.fields : [],
    where: d.where && typeof d.where === "object" ? d.where : {},
    order_by: d.order_by ?? null,
    limit,
    include: Array.isArray(d.include) ? d.include : [],
  };
}
