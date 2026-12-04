/**
 * LLM field extraction (port of ocr-service app/llm.py — same tool schema and
 * prompt) plus the vision-model page transcription that replaces PaddleOCR.
 * Both resolve null when no LLM_API_KEY is set, so callers fall back to the
 * regex extractor / a "needs an LLM to read scans" issue.
 */
import { chat, chatTool, llmConfig, llmConfigured, type ToolDef } from "../llm";

const EXTRACT_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "invoice_fields",
    description: "Structured fields read verbatim from an invoice document.",
    parameters: {
      type: "object",
      properties: {
        vendor_name: { type: "string", description: "the seller / who issued the invoice" },
        buyer_name: { type: "string", description: "the buyer, under Bill To / Ship To / Sold To" },
        invoice_number: { type: "string" },
        invoice_date: { type: "string", description: "YYYY-MM-DD" },
        due_date: { type: "string", description: "YYYY-MM-DD" },
        amount: { type: "number", description: "grand total, including tax" },
        tax_amount: { type: "number", description: "GST / total tax" },
        line_items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              quantity: { type: "number" },
              unit_price: { type: "number" },
              line_amount: { type: "number" },
            },
          },
        },
      },
    },
  },
};

const EXTRACT_SYSTEM =
  "Extract invoice fields from the document text. Use only what is " +
  "present; omit anything you cannot read. Dates as YYYY-MM-DD. `amount` is the " +
  "grand total INCLUDING tax. The raw text is column-flattened: two side-by-side " +
  "blocks (e.g. FROM / BILL TO) can appear interleaved line-by-line rather than " +
  "grouped together. In particular, when two such labels are stacked directly on " +
  'top of each other with no value between them (e.g. a line "FROM" immediately ' +
  'followed by a line "BILL TO"), the very next line after both labels is the ' +
  "FROM (vendor) value — read forward from there for the buyer/BILL TO value, " +
  'skipping over role or job-title lines (e.g. "Freelance Service Provider", ' +
  '"Sales Manager") which are never the vendor_name or buyer_name themselves, ' +
  "only a description of the person named just above them. vendor_name is who " +
  "issued/sent the invoice (FROM, sold by, the signature at the bottom); " +
  "buyer_name is who it's billed to (BILL TO, TO, customer). Each is a short " +
  "name/company only — never merge multiple lines or roles into one field.";

/** Structured read of the combined document text. Returns the raw tool-call
 * args, or null (offline / empty / model declined) so the caller falls back to
 * the regex extractor. Throws on an LLM/network error (caller also falls back). */
export async function extractFieldsLlm(text: string): Promise<Record<string, any> | null> {
  if (!llmConfigured() || !text.trim()) return null;
  return chatTool({
    messages: [
      { role: "system", content: EXTRACT_SYSTEM },
      { role: "user", content: text.slice(0, 16000) },
    ],
    tools: [EXTRACT_TOOL],
    toolChoice: { type: "function", function: { name: "invoice_fields" } },
    temperature: 0,
    timeoutMs: 25_000,
  });
}

const VISION_PROMPT =
  "This is a scanned page of an invoice or similar business document. Transcribe ALL of " +
  "its text exactly as printed — every label, value, number, date, address, GSTIN and " +
  "table row — one printed line per output line, top to bottom. For side-by-side blocks " +
  "(e.g. FROM / BILL TO), transcribe the left block first, then the right block. Keep " +
  "table rows on one line with cells separated by spaces. Do not summarise, translate, " +
  "correct, or add anything that is not printed. Output only the transcribed text. If " +
  "the image contains no readable text, output nothing.";

/** Vision-model OCR of one page image -> plain text. Throws on LLM error. */
export async function visionTranscribe(image: Uint8Array, mime: string): Promise<string> {
  const url = `data:${mime};base64,${Buffer.from(image).toString("base64")}`;
  const r = await chat({
    model: llmConfig().visionModel,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: VISION_PROMPT },
          { type: "image_url", image_url: { url } },
        ],
      },
    ],
    temperature: 0,
    maxTokens: 4096,
    timeoutMs: 35_000,
  });
  return (r.content ?? "")
    .replace(/^```[a-z]*\n?|\n?```$/g, "")
    .trim();
}
