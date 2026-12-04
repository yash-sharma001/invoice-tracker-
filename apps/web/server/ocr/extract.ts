/**
 * Combine routed pages into one document, extract fields, and tag each field
 * with a confidence. Faithful port of ocr-service app/extract.py.
 *
 * Confidence capping: an OCR-sourced field can't be more reliable than the text
 * it was read from. All pages are merged into one blob without per-field page
 * attribution, so the cap is conservative — the *minimum* OCR page confidence
 * whenever any page was OCR'd (here: transcribed by the vision model).
 */
import { extractFieldsLlm } from "./llm";

export const FIELDS = [
  "vendor_name",
  "buyer_name",
  "invoice_number",
  "invoice_date",
  "due_date",
  "amount",
  "tax_amount",
] as const;
export type FieldName = (typeof FIELDS)[number];

export interface SourcePage {
  page: number;
  method: "direct" | "ocr";
  confidence: number;
}

export interface RoutedPage {
  page_num: number;
  method: "direct" | "ocr";
  direct_text: string | null;
}

export interface LineItem {
  description: string;
  quantity: number;
  unit_price: number;
  line_amount: number;
}

export interface ExtractedFields {
  vendor_name: string | null;
  buyer_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  due_date: string | null;
  amount: number | null;
  tax_amount: number | null;
  line_items: LineItem[];
  field_confidences: Record<FieldName, number>;
}

/** Raw extractor output (regex or LLM tool-call args) before normalisation. */
export type RawFields = Record<string, any>;

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

const DATE_PATTERNS: [RegExp, "ymd" | "dmy" | "dMy" | "Mdy"][] = [
  [/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/, "ymd"],
  [/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/, "dmy"],
  [/\b(\d{1,2})[ .\-]([A-Za-z]{3,9})\.?[ .\-,]+(\d{4})\b/, "dMy"],
  [/\b([A-Za-z]{3,9})\.?[ .\-]+(\d{1,2}),?[ .\-]+(\d{4})\b/, "Mdy"],
];

// money like 1,23,456.78 / 24,990.00 / 29488.20 — needs a grouping comma or 2dp
const MONEY_RE = /(?<![\d.,])(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+\.\d{2})(?!\d)/;

const COMPANY_HINT = new RegExp(
  String.raw`\b(pvt|p\.?v\.?t|ltd|limited|inc|llp|llc|corp|company|co\b|&|technologies|industries` +
    String.raw`|enterprises|solutions|services|systems|traders|associates|international)\b`,
  "i",
);

/** Python truthiness for the values the extractors produce. */
const truthy = (v: unknown) => v !== null && v !== undefined && v !== "" && v !== 0 && !Number.isNaN(v);

/** Python's str.strip(chars). */
function stripChars(s: string, chars: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

export const round2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const round4 = (x: number) => Math.round((x + Number.EPSILON) * 10000) / 10000;

export function normDate(s: string | null | undefined): string | null {
  for (const [rx, kind] of DATE_PATTERNS) {
    const m = rx.exec(s ?? "");
    if (!m) continue;
    let y: string, mo: number, d: string;
    if (kind === "ymd") {
      [y, mo, d] = [m[1], Number(m[2]), m[3]];
    } else if (kind === "dmy") {
      [d, mo, y] = [m[1], Number(m[2]), m[3]];
      if (y.length === 2) y = "20" + y;
    } else {
      const name = (kind === "dMy" ? m[2] : m[1]).slice(0, 3).toLowerCase();
      const idx = MONTHS.indexOf(name);
      if (idx < 0) continue; // Python: ValueError -> next pattern
      mo = idx + 1;
      [d, y] = kind === "dMy" ? [m[1], m[3]] : [m[2], m[3]];
    }
    const dn = Number(d);
    const iso = `${String(Number(y)).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(dn).padStart(2, "0")}`;
    return mo >= 1 && mo <= 12 && dn >= 1 && dn <= 31 ? iso : null;
  }
  return null;
}

export function money(s: string | null | undefined): number | null {
  const m = MONEY_RE.exec(s ?? "");
  if (!m) return null;
  const v = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(v) ? v : null;
}

/** Pages -> one text blob + per-page source map. `ocrResults` keyed by page_num. */
export function combinePages(
  routed: RoutedPage[],
  ocrResults: Record<number, { text?: string; avg_confidence?: number }>,
): { full_text: string; source_map: SourcePage[] } {
  const full: string[] = [];
  const sourceMap: SourcePage[] = [];
  for (const p of routed) {
    if (p.method === "direct") {
      full.push(p.direct_text ?? "");
      sourceMap.push({ page: p.page_num, method: "direct", confidence: 1.0 });
    } else {
      const o = ocrResults[p.page_num] ?? {};
      full.push(o.text ?? "");
      sourceMap.push({ page: p.page_num, method: "ocr", confidence: round4(Number(o.avg_confidence ?? 0) || 0) });
    }
  }
  return { full_text: full.join("\n").trim(), source_map: sourceMap };
}

/** float(str(s).replace(",", "").replace("₹", "").strip()) or null. */
export function num(s: unknown): number | null {
  if (s === null || s === undefined) return null;
  const t = String(s).replace(/,/g, "").replace(/₹/g, "").trim();
  if (t === "") return null;
  const v = Number(t);
  return Number.isNaN(v) ? null : v;
}

/** An invoice-number-shaped token: has a digit, len >= 5, not a GSTIN/PAN line,
 * not pure digits/punctuation (dates, pin codes, phone numbers). */
export function invoiceId(s: string | null | undefined): string | null {
  const str = s ?? "";
  if (/gstin|gst\s*no|pan\b|hsn|sac\b|ifsc|a\/?c\s*no/i.test(str)) return null;
  for (const tok of str.match(/[A-Za-z0-9][A-Za-z0-9/_.\-]{4,}/g) ?? []) {
    if (!/\d/.test(tok)) continue;
    if (/^[\d,./\-]+$/.test(tok)) continue; // a date / number, not an id
    if (/^\d{2}[A-Z]{5}\d{4}[A-Z]\d[A-Z\d]{2}$/.test(tok)) continue; // GSTIN
    return stripChars(tok, ".,-");
  }
  return null;
}

/**
 * Layout-tolerant best-effort. OCR of a real invoice interleaves multi-column
 * headers and puts labels and values on different lines, so: find a label
 * anywhere, then scan the next few lines for a value of the right shape. This
 * is the fallback — the LLM path handles arbitrary layouts far better.
 */
export function extractFieldsRegex(text: string): RawFields {
  const lines = text
    .split(/\r\n|\r|\n/)
    .map((ln) => ln.trim())
    .filter(Boolean);
  const low = lines.map((ln) => ln.toLowerCase());

  function afterLabel<T>(labelRx: RegExp, valueFn: (s: string) => T | null, window = 6): T | null {
    for (let i = 0; i < lines.length; i++) {
      const m = labelRx.exec(lines[i]);
      if (!m) continue;
      let got = valueFn(lines[i].slice(m.index + m[0].length)); // value trailing the label
      if (truthy(got)) return got;
      for (let j = i + 1; j < Math.min(i + 1 + window, lines.length); j++) {
        got = valueFn(lines[j]); // ...or just below
        if (truthy(got)) return got;
      }
    }
    return null;
  }

  const invoice_number = afterLabel(/invoice\s*(?:no\.?|number|num|#|ref)/i, invoiceId);
  const invoice_date =
    afterLabel(/invoice\s*date|date\s*of\s*invoice|bill(?:ing)?\s*date/i, normDate) ??
    afterLabel(/\bdate\b(?!\s*of\s*supply)/i, normDate);
  const due_date = afterLabel(/due\s*date|payment\s*due|pay(?:able)?\s*by/i, normDate);

  // vendor: labelled if possible; else the first company-looking line above the
  // BILL TO / SHIP TO / customer block (that block is the *buyer*).
  let vendor_name = afterLabel(
    /vendor|supplier|sold\s*by|seller|bill\s*from|from\s*:/i,
    (s) => stripChars(s, " :-.") || null,
    2,
  );
  if (!vendor_name) {
    let stop = low.findIndex((ln) => /bill\s*to|ship\s*to|sold\s*to|buyer|customer|invoice\s*(no|number|#)/.test(ln));
    if (stop < 0) stop = lines.length;
    for (const ln of lines.slice(0, Math.max(stop, 1))) {
      if (COMPANY_HINT.test(ln) && !/invoice|gstin|tax\s*invoice|statement/i.test(ln)) {
        vendor_name = stripChars(ln, " .:-");
        break;
      }
    }
  }

  // buyer: the company-looking line under BILL TO / SHIP TO / SOLD TO — the
  // mirror of the vendor lookup above. Feeds match.ts's payable/receivable guess.
  const buyer_name = afterLabel(
    /bill\s*to|ship\s*to|sold\s*to|buyer\s*:|customer\s*:/i,
    (s) => (COMPANY_HINT.test(s) || s.trim().length > 3 ? stripChars(s, " :-.") : null),
    3,
  );

  // grand total: prefer explicit "total due / grand total / amount payable"
  // phrasing over "subtotal"; take the largest money on/near that line.
  let total: number | null = null;
  for (let i = 0; i < low.length; i++) {
    if (
      /\b(grand\s*total|total\s*due|total\s*payable|amount\s*payable|balance\s*due|amount\s*due|net\s*payable|total\s*amount)\b/.test(
        low[i],
      )
    ) {
      const near: number[] = [];
      for (let k = i; k < Math.min(i + 3, lines.length); k++) {
        const c = money(lines[k]);
        if (truthy(c)) near.push(c as number);
      }
      if (near.length) {
        total = Math.max(...near);
        break;
      }
    }
  }
  if (total === null) {
    const all = lines.map(money).filter((m): m is number => truthy(m));
    total = all.length ? Math.max(...all) : null;
  }

  // tax: sum the CGST/SGST/IGST components (each label and its amount may be on
  // separate OCR lines), else a single GST/Tax/VAT line. `seen` stops the SGST
  // scan from re-counting the CGST amount.
  const compRx = /\b(cgst|sgst|igst|utgst)\b/i;
  const seen = new Set<number>();
  const components: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!compRx.test(lines[i])) continue;
    for (let j = i; j < Math.min(i + 3, lines.length); j++) {
      const v = money(lines[j]);
      if (v !== null && !seen.has(j)) {
        components.push(v);
        seen.add(j);
        break;
      }
    }
  }
  const tax_amount = components.length
    ? round2(components.reduce((a, b) => a + b, 0))
    : // (?!...): the "TAX INVOICE" heading / "GST No" lines are labels for
      // something else — matching them read the subtotal below as the tax.
      afterLabel(/\b(gst|tax|vat)\b(?!\s*(?:invoice|no\b|number|reg|id\b))\s*(?:amount|total)?/i, money);

  return {
    vendor_name,
    buyer_name,
    invoice_number,
    invoice_date,
    due_date,
    amount: truthy(total) ? round2(total as number) : null, // grand total incl. tax — see extract()
    tax_amount,
    line_items: [],
  };
}

function ocrConfidenceCap(sourceMap: SourcePage[]): number | null {
  const confs = sourceMap.filter((s) => s.method === "ocr").map((s) => s.confidence);
  return confs.length ? Math.min(...confs) : null;
}

function normLineItems(rawItems: unknown): LineItem[] {
  if (!Array.isArray(rawItems)) return [];
  const out: LineItem[] = [];
  for (const it of rawItems) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const r = it as Record<string, unknown>;
    out.push({
      description: String(r.description ?? "").trim(),
      quantity: num(r.quantity) || 0,
      unit_price: num(r.unit_price) || 0,
      line_amount: num(r.line_amount) || 0,
    });
  }
  return out;
}

export interface ExtractDeps {
  /** LLM structured read; resolves null when offline / declined. Throwing = fall back to regex. */
  llm?: (text: string) => Promise<RawFields | null>;
}

/** -> {<FIELDS>, line_items, field_confidences}. */
export async function extract(fullText: string, sourceMap: SourcePage[], deps: ExtractDeps = {}): Promise<ExtractedFields> {
  let llmOut: RawFields | null = null;
  try {
    llmOut = await (deps.llm ?? extractFieldsLlm)(fullText);
  } catch {
    llmOut = null;
  }
  const usedLlm = llmOut !== null && llmOut !== undefined;
  const raw: RawFields = usedLlm ? (llmOut as RawFields) : extractFieldsRegex(fullText);

  const cap = ocrConfidenceCap(sourceMap); // null -> fully digital document
  const base = usedLlm ? 0.97 : 0.5; // LLM read vs regex heuristic

  const fields: Record<string, any> = {};
  const confs = {} as Record<FieldName, number>;
  for (const k of FIELDS) {
    let v = raw[k];
    if (k === "amount" || k === "tax_amount") v = num(v);
    else if (typeof v === "string") v = v.trim() || null;
    if (v === undefined) v = null;
    fields[k] = v;
    confs[k] = v === null || v === "" ? 0.0 : round4(cap !== null ? Math.min(base, cap) : base);
  }

  // Both extractors read `amount` as the grand total incl. tax — the one
  // unambiguous number on most invoices. Everything downstream expects amount
  // to be the pre-tax figure and adds tax_amount back on top, so convert once.
  if (fields.amount !== null && fields.tax_amount !== null) {
    fields.amount = round2(fields.amount - fields.tax_amount);
  }

  return {
    ...(fields as Omit<ExtractedFields, "line_items" | "field_confidences">),
    line_items: normLineItems(raw.line_items),
    field_confidences: confs,
  };
}
