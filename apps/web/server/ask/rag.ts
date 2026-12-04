/**
 * Hybrid query routing — port of genai-service app/rag.py.
 *
 * Aggregation / filter questions ("total exposure to X", "how many overdue")
 * have exact answers in Postgres — they go through the structured path (LLM ->
 * whitelisted spec -> parameterized SQL), never text search. Text search (the
 * stand-in for the old pgvector search) is only for "mentions X" / "similar to"
 * questions. Ambiguous questions fall to an LLM classifier biased toward
 * `structured` — a wrong structured query is easy to spot; a wrong fuzzy match
 * presented as fact is not.
 */
import { sql } from "../db";
import { llmConfigured } from "../llm";
import { build, routeOffline, specFromToolArgs, type Party, type QuerySpec } from "./queryBuilder";
import { classifyRoute, planQuery, synthesize, type StructuredResult, type TextMatch } from "./llm";
import { textSearch } from "./search";
import { SEMANTIC_HINTS, STRUCTURED_HINTS } from "./hints";
import { NotAllowed } from "./whitelist";

export type Route = "structured" | "semantic" | "both";

export const OFF_TOPIC_ANSWER =
  "I can only help with questions about your invoices, vendors, customers, " +
  'payments and predictions — try something like "overdue invoices" or ' +
  '"top vendors by exposure".';

/** Swappable for tests (the Python tests monkeypatched module attributes). */
export const deps = {
  llmConfigured,
  planQuery,
  classifyRoute,
  synthesize,
  textSearch,
  async runSpec(spec: QuerySpec, companyId: string): Promise<Record<string, any>[]> {
    const { text, params } = build(spec, companyId);
    return [...(await sql.unsafe(text, params as any[]))];
  },
  async listParties(companyId: string): Promise<Party[]> {
    const rows = await sql`
      select id, name, 'vendor' as kind from vendors where company_id = ${companyId}
      union all
      select id, name, 'customer' as kind from customers where company_id = ${companyId}`;
    return rows as unknown as Party[];
  },
};

export async function classifyQuestion(question: string): Promise<Route> {
  const ql = question.toLowerCase();
  const s = STRUCTURED_HINTS.some((k) => ql.includes(k));
  const m = SEMANTIC_HINTS.some((k) => ql.includes(k));
  if (s && !m) return "structured";
  if (m && !s) return "semantic";
  if (s && m) return "both";
  return deps.classifyRoute(question); // ambiguous — LLM, biased to 'structured'
}

function invoiceIds(table: string, rows: Record<string, any>[]): string[] {
  return table === "invoices" ? rows.filter((r) => r.id).map((r) => String(r.id)) : [];
}

/** routeOffline + the live vendor/customer list so "invoices from <name>" works offline. */
async function routeOfflineLive(question: string, companyId: string) {
  let parties: Party[] = [];
  try {
    parties = await deps.listParties(companyId);
  } catch {
    parties = [];
  }
  return routeOffline(question, parties);
}

/**
 * Question -> whitelisted SQL -> rows. Returns {what: "off_topic"} when a
 * configured LLM was asked and cleanly declined (greeting / not about the
 * data) — that must not fall through to the offline router, which can't say
 * "no match" and would hand back an arbitrary invoice list. Throws NotAllowed /
 * DB errors.
 */
export async function answerStructured(question: string, companyId: string): Promise<StructuredResult> {
  let toolArgs: Record<string, any> | null = null;
  let llmCallFailed = false;
  try {
    toolArgs = await deps.planQuery(question); // null when offline / model declined
  } catch {
    llmCallFailed = true;
  }

  if (toolArgs === null && deps.llmConfigured() && !llmCallFailed) {
    return { rows: [], invoice_ids: [], table: null, what: "off_topic" };
  }

  let spec: QuerySpec;
  let what: string;
  if (toolArgs) {
    try {
      spec = specFromToolArgs(toolArgs);
      what = `${spec.table} matching the model's chosen filters`;
      build(spec, companyId); // validate now: NotAllowed (e.g. an invented column) -> degrade below
    } catch {
      ({ spec, what } = await routeOfflineLive(question, companyId)); // degrade, don't error
    }
  } else {
    ({ spec, what } = await routeOfflineLive(question, companyId));
  }

  const rows = await deps.runSpec(spec, companyId);
  return { rows, invoice_ids: invoiceIds(spec.table, rows), table: spec.table, what };
}

async function safeStructured(question: string, companyId: string): Promise<StructuredResult | null> {
  try {
    return await answerStructured(question, companyId);
  } catch (e) {
    if (!(e instanceof NotAllowed)) console.error("ask: structured query failed", e);
    return null;
  }
}

async function safeSemantic(question: string, companyId: string): Promise<TextMatch[] | null> {
  try {
    return await deps.textSearch(question, companyId);
  } catch (e) {
    console.error("ask: text search failed", e);
    return null;
  }
}

export interface AskResult {
  answer: string;
  invoice_ids: string[];
  route: Route;
  structured: { table: string | null; what: string; row_count: number } | null;
  semantic: { invoice_id: string; similarity: number; text: string }[];
}

export async function handleQuery(question: string, companyId: string): Promise<AskResult> {
  let route = await classifyQuestion(question);
  let structured: StructuredResult | null = null;
  let semantic: TextMatch[] | null = null;

  if (route === "structured" || route === "both") {
    structured = await safeStructured(question, companyId);
    if (structured?.what === "off_topic") {
      return { answer: OFF_TOPIC_ANSWER, route, invoice_ids: [], structured: null, semantic: [] };
    }
  }

  if (route === "semantic" || route === "both") {
    semantic = await safeSemantic(question, companyId);
    if (!semantic?.length && route === "semantic") {
      // search failed, or legitimately found nothing -> fall back to the
      // structured answer rather than dead-ending on "No matching invoices."
      route = "structured";
      structured = await safeStructured(question, companyId);
      if (structured?.what === "off_topic") {
        return { answer: OFF_TOPIC_ANSWER, route, invoice_ids: [], structured: null, semantic: [] };
      }
    }
  }

  const answer = await deps.synthesize(question, structured, semantic);
  const ids = [...(structured?.invoice_ids ?? []), ...(semantic ?? []).map((r) => r.invoice_id)];

  return {
    answer,
    route,
    invoice_ids: [...new Set(ids)],
    structured: structured ? { table: structured.table, what: structured.what, row_count: structured.rows.length } : null,
    semantic: (semantic ?? []).map((r) => ({
      invoice_id: r.invoice_id,
      similarity: Math.round(r.similarity * 10000) / 10000,
      text: r.chunk_text,
    })),
  };
}
