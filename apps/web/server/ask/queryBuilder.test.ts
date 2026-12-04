// Port of services/genai-service/tests/test_query_builder.py (SQL instead of GraphQL).
import { describe, expect, it } from "vitest";
import { build, routeOffline, specFromToolArgs, todayIso } from "./queryBuilder";
import { NotAllowed } from "./whitelist";

const CO = "11111111-1111-1111-1111-111111111111";
const VID = "22222222-2222-2222-2222-222222222222";

describe("routeOffline", () => {
  it("overdue is derived: not paid and past due", () => {
    const { spec } = routeOffline("which invoices are overdue?");
    expect(spec.table).toBe("invoices");
    expect(spec.where).toEqual({ payment_status: { _neq: "paid" }, due_date: { _lt: todayIso() } });
    const { text, params } = build(spec, CO);
    expect(text).toContain("from invoices t");
    expect(text).toContain("order by t.due_date asc");
    expect(text).toContain("t.payment_status <> $2::text and t.due_date < $3::date");
    expect(params).toEqual([CO, "paid", todayIso()]);
    expect(text).toContain("as vendor"); // include vendor
  });

  it("falls through to the largest invoices", () => {
    expect(routeOffline("summarize high-risk invoices this month").spec).toMatchObject({ table: "invoices", order_by: { amount: "desc" } });
    expect(routeOffline("anything at all").spec).toMatchObject({ table: "invoices", order_by: { amount: "desc" } });
  });

  it("status keywords: unpaid before paid", () => {
    expect(routeOffline("show unpaid bills").spec.where).toEqual({ payment_status: { _eq: "unpaid" } });
    expect(routeOffline("what got paid").spec.where).toEqual({ payment_status: { _eq: "paid" } });
    expect(routeOffline("anything awaiting approval?").spec.where).toEqual({ approval_status: { _eq: "pending" } });
  });

  it("party by full name or distinctive first word, combined with status", () => {
    const parties = [{ id: VID, name: "Globex Corporation", kind: "vendor" as const }];
    const r = routeOffline("total exposure to globex", parties);
    expect(r.spec.where).toEqual({ vendor_id: { _eq: VID } });
    expect(r.what).toBe("invoices for Globex Corporation");
    const o = routeOffline("overdue invoices from Globex Corporation", parties);
    expect(o.spec.where).toMatchObject({ vendor_id: { _eq: VID }, payment_status: { _neq: "paid" } });
    const c = routeOffline("unpaid from acme", [{ id: VID, name: "Acme Ltd", kind: "customer" }]);
    expect(c.spec.where).toEqual({ customer_id: { _eq: VID }, payment_status: { _eq: "unpaid" } });
  });

  it("vendor list", () => {
    expect(routeOffline("list our vendors").spec.table).toBe("vendors");
  });
});

describe("build — whitelist enforcement", () => {
  const rejects = (fn: () => unknown) => expect(fn).toThrow(NotAllowed);

  it("rejects tables, fields, operators, invented columns", () => {
    rejects(() => build({ table: "approvals" }, CO));
    rejects(() => build({ table: "users" }, CO));
    rejects(() => build({ table: "invoices", fields: ["created_by"] }, CO));
    rejects(() => build({ table: "invoices", where: { amount: { _evil: 1 } } }, CO));
    rejects(() => build({ table: "invoices", where: { company_id: { _eq: CO } } }, CO));
    rejects(() => build({ table: "invoices", where: { party_name: { _eq: "x" } } }, CO));
    rejects(() => build({ table: "invoices", order_by: { created_by: "asc" } }, CO));
    rejects(() => build({ table: "invoices", where: { _or: [] } }, CO));
  });

  it("rejects values of the wrong shape (no SQL from strings)", () => {
    rejects(() => build({ table: "invoices", where: { vendor_id: { _eq: "Globex" } } }, CO));
    rejects(() => build({ table: "invoices", where: { amount: { _gt: "1; drop table invoices" } } }, CO));
    rejects(() => build({ table: "invoices", where: { due_date: { _lt: "yesterday" } } }, CO));
    rejects(() => build({ table: "invoices", where: { department: { _eq: { nested: 1 } } } }, CO));
  });

  it("values are bound parameters; company_id always first", () => {
    const { text, params } = build(
      { table: "invoices", where: { department: { _eq: "IT'; drop table x; --" }, amount: { _in: [1, 2] } } },
      CO,
    );
    expect(text).not.toContain("drop table");
    expect(text).toMatch(/where t\.company_id = \$1 and /);
    expect(text).toContain("t.amount in ($3::numeric, $4::numeric)");
    expect(params).toEqual([CO, "IT'; drop table x; --", 1, 2]);
  });

  it("virtual party-name filters join the party table, scoped by company", () => {
    const { text, params } = build({ table: "invoices", where: { vendor_name: { _ilike: "%globex%" } } }, CO);
    expect(text).toContain("left join vendors r_vendor on r_vendor.id = t.vendor_id and r_vendor.company_id = t.company_id");
    expect(text).toContain("r_vendor.name::text ilike $2");
    expect(params[1]).toBe("%globex%");
  });

  it("_and is flattened; unknown include is dropped", () => {
    const { text } = build(
      { table: "invoices", where: { _and: [{ direction: { _eq: "receivable" } }, { payment_status: { _eq: "unpaid" } }] }, include: ["amount"] },
      CO,
    );
    expect(text).toContain("t.direction = $2::text and t.payment_status = $3::text");
    expect(text).not.toContain("join");
  });
});

describe("specFromToolArgs + limit clamp", () => {
  it("clamps to 100", () => {
    const s = specFromToolArgs({ table: "invoices", where: { department: { _eq: "IT" } }, limit: 9999 });
    const { text, params } = build(s, CO);
    expect(text).toMatch(/limit 100$/);
    expect(params).toEqual([CO, "IT"]);
  });

  it("parses JSON strings and rejects a missing table", () => {
    expect(specFromToolArgs('{"table":"vendors"}').table).toBe("vendors");
    expect(() => specFromToolArgs({ where: {} })).toThrow();
  });
});
