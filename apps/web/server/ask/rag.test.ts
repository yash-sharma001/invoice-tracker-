// Port of services/genai-service/tests/test_rag_router.py (+ text-search terms).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { OFF_TOPIC_ANSWER, answerStructured, classifyQuestion, deps, handleQuery } from "./rag";
import { searchTerms } from "./search";

const CO = "company-1";
const saved = { ...deps };
const savedKey = process.env.LLM_API_KEY;
beforeAll(() => {
  delete process.env.LLM_API_KEY;
});
afterAll(() => {
  if (savedKey !== undefined) process.env.LLM_API_KEY = savedKey;
});
afterEach(() => Object.assign(deps, saved));

describe("off-topic short circuit", () => {
  it("a clean LLM decline is off_topic, not the offline router", async () => {
    deps.llmConfigured = () => true;
    deps.planQuery = async () => null;
    expect(await answerStructured("hi", CO)).toEqual({ rows: [], invoice_ids: [], table: null, what: "off_topic" });
  });

  it("a failed LLM call degrades to the offline router", async () => {
    deps.llmConfigured = () => true;
    deps.planQuery = async () => {
      throw new Error("network error");
    };
    deps.listParties = async () => [];
    deps.runSpec = async () => [];
    const r = await answerStructured("overdue invoices", CO);
    expect(r.what).toMatch(/^overdue invoices/);
  });

  it("handleQuery returns the off-topic answer, nothing else", async () => {
    deps.llmConfigured = () => true;
    deps.planQuery = async () => null;
    deps.synthesize = async () => {
      throw new Error("must not be called");
    };
    const hq = await handleQuery("how many invoices are overdue", CO);
    expect(hq.answer).toBe(OFF_TOPIC_ANSWER);
    expect(hq.invoice_ids).toEqual([]);
    expect(hq.structured).toBeNull();
    expect(hq.semantic).toEqual([]);
  });
});

it("an invalid LLM filter column degrades to the offline router", async () => {
  deps.llmConfigured = () => true;
  deps.planQuery = async () => ({ table: "invoices", where: { bank_name: { _eq: "State Bank of India" } } });
  deps.listParties = async () => [];
  let ran: any = null;
  deps.runSpec = async (spec) => {
    ran = spec;
    return [];
  };
  const r = await answerStructured("payment pending from State Bank of India", CO);
  expect(r.what).not.toBe("off_topic");
  expect(r.table).toBe("invoices");
  expect(r.rows).toEqual([]);
  expect(ran.where).toEqual({ approval_status: { _eq: "pending" } });
});

it("a valid LLM spec runs as-is and cites invoice ids", async () => {
  deps.llmConfigured = () => true;
  deps.planQuery = async () => ({ table: "invoices", where: { vendor_name: { _ilike: "%globex%" } }, include: ["vendor"] });
  deps.runSpec = async () => [{ id: "a", amount: "10" }, { id: "b", amount: "5" }];
  const r = await answerStructured("total exposure to Globex", CO);
  expect(r.what).toBe("invoices matching the model's chosen filters");
  expect(r.invoice_ids).toEqual(["a", "b"]);
});

it("empty text search falls back to the structured answer", async () => {
  deps.textSearch = async () => [];
  deps.llmConfigured = () => false;
  deps.planQuery = async () => null;
  deps.listParties = async () => [];
  deps.runSpec = async () => [{ id: "x", amount: "100" }];
  const r = await handleQuery("find invoices similar to X", CO);
  expect(r.route).toBe("structured");
  expect(r.structured).not.toBeNull();
  expect(r.invoice_ids).toEqual(["x"]);
});

it("text matches are cited offline in the Python style", async () => {
  deps.llmConfigured = () => false;
  deps.textSearch = async () => [
    { invoice_id: "i1", chunk_text: "Invoice GX-1 from Globex\nAmount: 10", similarity: 1 },
    { invoice_id: "i2", chunk_text: "Invoice GX-2 from Globex\nAmount: 20", similarity: 0.5 },
  ];
  const r = await handleQuery("which invoices mention a late-delivery penalty", CO);
  expect(r.route).toBe("semantic");
  expect(r.answer).toBe("Most similar: GX-1 from Globex, GX-2 from Globex.");
  expect(r.invoice_ids).toEqual(["i1", "i2"]);
});

it("offline structured answer: count, ₹ total, largest", async () => {
  deps.llmConfigured = () => false;
  deps.listParties = async () => [];
  deps.runSpec = async () => [
    { id: "a", amount: "1500000.00" },
    { id: "b", amount: "250000.50" },
  ];
  const r = await handleQuery("how many invoices are overdue", CO);
  expect(r.answer).toBe(
    "2 record(s) for: overdue invoices, oldest due date first. They total ₹1,750,000; largest ₹1,500,000.",
  );
  deps.runSpec = async () => [];
  expect((await handleQuery("how many invoices are overdue", CO)).answer).toBe(
    "No records match that (overdue invoices, oldest due date first).",
  );
});

describe("classifyQuestion (no LLM -> ambiguous is structured)", () => {
  it.each([
    ["what is the total exposure to Zensar?", "structured"],
    ["how many invoices are overdue this month", "structured"],
    ["average days to pay per vendor", "structured"],
    ["find invoices similar to this one", "semantic"],
    ["which invoices mention a late-delivery penalty", "semantic"],
    ["total amount for invoices similar to INV-1", "both"],
    ["tell me about vendor payments", "structured"],
  ])("%s -> %s", async (q, want) => {
    deps.llmConfigured = () => false;
    expect(await classifyQuestion(q)).toBe(want);
  });
});

describe("searchTerms", () => {
  it("keeps content words, crude-stems, drops scaffolding", () => {
    expect(searchTerms("which invoices mention a late-delivery penalty")).toEqual(["late", "delivery", "penalty"]);
    expect(searchTerms("invoices that mention penalties for GX-2026-0042")).toEqual(["penalt", "gx-2026-0042"]);
    expect(searchTerms("find invoices similar to this one")).toEqual([]);
  });
});
