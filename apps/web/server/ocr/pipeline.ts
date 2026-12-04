/**
 * Single-document pipeline (port of ocr-service app/pipeline.py):
 *   read -> (vision-OCR scanned pages / images) -> extract -> validate ->
 *   direction guess -> duplicate check -> optionally persist to review_queue.
 *
 * What replaced what:
 *   - PyMuPDF text layer      -> unpdf (pdf.js serverless build), per page
 *   - PaddleOCR on scans      -> the LLM vision model (LLM_VISION_MODEL) transcribes
 *                                the page image; scanned PDF pages are read by
 *                                pulling the embedded scan image out with unpdf's
 *                                extractImages (no rasteriser / canvas needed)
 *   - Hasura                  -> direct SQL, scoped by company_id (./store)
 * No LLM key -> digital PDFs still work (regex extractor); scans/images come
 * back with a clear issue instead of text.
 */
import { combinePages, extract, type ExtractDeps, type ExtractedFields, type RoutedPage, type SourcePage } from "./extract";
import { validate } from "./validation";
import { inferDirection } from "./match";
import { imageKind, isPdf, isRealText } from "./routing";
import { ocrConfig } from "./config";
import { encodeGrayPng, rgbaToGray } from "./image";
import { visionTranscribe } from "./llm";
import { llmConfigured } from "../llm";
import * as store from "./store";
import type { PossibleDuplicate } from "./store";

export interface UploadedDocument {
  filename?: string | null;
  contentType?: string | null;
  bytes: Uint8Array | ArrayBuffer;
}

/** Same JSON shape ocr-service's POST /extract returned (components/upload/DocumentReviewForm's OcrResult). */
export interface ExtractResult {
  extracted_fields: ExtractedFields | Record<string, never>;
  source_map: SourcePage[];
  full_text: string;
  possible_duplicate: PossibleDuplicate | null;
  direction: "payable" | "receivable";
  counterparty_name: string | null;
  direction_detected: boolean;
  valid: boolean;
  issues: string[];
  review_queue_id: string | null;
}

export interface PipelineDeps extends ExtractDeps {
  vision?: (image: Uint8Array, mime: string) => Promise<string>;
  /** override llmConfigured() (tests) */
  visionEnabled?: () => boolean;
  fetchCompanySettings?: typeof store.fetchCompanySettings;
  findExistingByNumber?: typeof store.findExistingByNumber;
  insertReviewQueue?: typeof store.insertReviewQueue;
}

export interface ExtractOptions {
  /** Bulk uploads: persist to review_queue even when valid (nobody is watching
   * the tab to click "create"). The interactive single upload leaves this off
   * and hands a valid result back to the browser. */
  alwaysQueue?: boolean;
  deps?: PipelineDeps;
}

const NO_VISION = "reading scans/images needs the vision model, and no LLM is configured on this server (LLM_API_KEY)";
const MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

type OcrPage = { text: string; avg_confidence: number };

/** Ingest -> route pages -> vision-OCR the scanned ones -> combine. `errors`
 * holds one human-readable note per page/document that couldn't be read. */
export async function readDocument(
  bytes: Uint8Array,
  contentType: string | null | undefined,
  deps: PipelineDeps = {},
): Promise<{ full_text: string; source_map: SourcePage[]; errors: string[] }> {
  const cfg = ocrConfig();
  const vision = deps.vision ?? visionTranscribe;
  const visionOn = (deps.visionEnabled ?? llmConfigured)();
  const errors: string[] = [];
  const ocrResults: Record<number, OcrPage> = {};
  let routed: RoutedPage[];

  const transcribe = async (img: Uint8Array, mime: string, label: string): Promise<OcrPage | null> => {
    try {
      const text = await vision(img, mime);
      if (!text.trim()) {
        errors.push(`${label}: no text could be read from the scan`);
        return null;
      }
      return { text, avg_confidence: cfg.visionConfidence };
    } catch (e) {
      errors.push(`${label}: OCR failed (${(e as Error).message})`);
      return null;
    }
  };

  if (isPdf(bytes, contentType)) {
    const { getDocumentProxy, extractImages } = await import("unpdf");
    let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
    try {
      // copy: pdf.js may detach the buffer it is handed
      pdf = await getDocumentProxy(new Uint8Array(bytes), { isOffscreenCanvasSupported: false } as any);
    } catch (e) {
      return { full_text: "", source_map: [], errors: [`could not open this PDF: ${(e as Error).message}`] };
    }
    try {
      routed = [];
      const pages = Math.min(pdf.numPages, cfg.maxPages);
      for (let i = 0; i < pages; i++) {
        const page = await pdf.getPage(i + 1);
        const tc = await page.getTextContent();
        const text = (tc.items as any[])
          .filter((it) => it.str != null)
          .map((it) => it.str + (it.hasEOL ? "\n" : ""))
          .join("");
        const real = isRealText(text);
        routed.push({ page_num: i, method: real ? "direct" : "ocr", direct_text: real ? text : null });
      }

      const scanned = routed.filter((p) => p.method === "ocr").map((p) => p.page_num);
      if (scanned.length && !visionOn) {
        errors.push(
          scanned.length === routed.length
            ? `this PDF has no text layer (a scan) — ${NO_VISION}`
            : `page(s) ${scanned.map((n) => n + 1).join(", ")} have no text layer (scans) — ${NO_VISION}`,
        );
      } else if (scanned.length) {
        await pool(scanned, 3, async (n) => {
          const label = `page ${n + 1}`;
          let png: Uint8Array | null = null;
          try {
            const imgs = await extractImages(pdf, n + 1);
            const big = imgs.sort((a, b) => b.width * b.height - a.width * a.height)[0];
            if (big && big.width >= 300 && big.height >= 300) {
              let side = cfg.visionMaxSide;
              do {
                const g = rgbaToGray(big.data, big.width, big.height, side);
                png = encodeGrayPng(g.gray, g.width, g.height);
                side = Math.floor(side * 0.7);
              } while (png.length > cfg.maxVisionImageBytes && side >= 600);
            }
          } catch {
            png = null;
          }
          if (!png || png.length > cfg.maxVisionImageBytes) {
            errors.push(
              `${label} has no text layer and its scan image could not be extracted — upload the scan as an image (JPG/PNG) instead`,
            );
            return;
          }
          const r = await transcribe(png, "image/png", label);
          if (r) ocrResults[n] = r;
        });
      }
    } finally {
      await pdf.loadingTask.destroy().catch(() => {});
    }
  } else {
    // image upload — no text layer to check, always OCR
    routed = [{ page_num: 0, method: "ocr", direct_text: null }];
    const kind = imageKind(bytes, contentType);
    if (!MIME[kind]) {
      errors.push(
        kind === "tiff"
          ? "TIFF images aren't supported — upload the scan as JPG or PNG (or as a PDF)"
          : "unsupported file type — upload a PDF, JPG, PNG or WebP",
      );
    } else if (!visionOn) {
      errors.push(`this is an image — ${NO_VISION}. Upload a digital (text) PDF instead.`);
    } else if (bytes.length > cfg.maxVisionImageBytes) {
      errors.push(
        `the image is ${(bytes.length / 1e6).toFixed(1)} MB — scans are read up to ${(cfg.maxVisionImageBytes / 1e6).toFixed(1)} MB; re-save it as a smaller JPG`,
      );
    } else {
      const r = await transcribe(bytes, MIME[kind], "image");
      if (r) ocrResults[0] = r;
    }
  }

  return { ...combinePages(routed, ocrResults), errors };
}

/** Run the full pipeline on one uploaded document for `companyId`. */
export async function extractDocument(
  doc: UploadedDocument,
  companyId: string,
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  if (!companyId) throw new Error("extractDocument: companyId is required");
  const deps = opts.deps ?? {};
  const s = {
    fetchCompanySettings: deps.fetchCompanySettings ?? store.fetchCompanySettings,
    findExistingByNumber: deps.findExistingByNumber ?? store.findExistingByNumber,
    insertReviewQueue: deps.insertReviewQueue ?? store.insertReviewQueue,
  };
  const bytes = doc.bytes instanceof Uint8Array ? doc.bytes : new Uint8Array(doc.bytes);
  const filename = doc.filename ?? null;

  const tryQueue = async (result: ExtractResult): Promise<string | null> => {
    try {
      return await s.insertReviewQueue(
        {
          extracted_fields: result.extracted_fields ?? {},
          source_map: result.source_map ?? [],
          full_text: result.full_text ?? "",
          filename,
          direction: result.direction,
          counterparty_name: result.counterparty_name,
        },
        result.issues ?? [],
        companyId,
      );
    } catch (e) {
      console.error("ocr: review_queue insert failed", e);
      return null;
    }
  };

  const combined = await readDocument(bytes, doc.contentType, deps);

  if (!combined.full_text) {
    const result: ExtractResult = {
      extracted_fields: {},
      source_map: combined.source_map,
      full_text: "",
      possible_duplicate: null,
      direction: "payable",
      counterparty_name: null,
      direction_detected: false,
      valid: false,
      issues: [combined.errors[0] ?? "no text could be read from this document"],
      review_queue_id: null,
    };
    if (opts.alwaysQueue) result.review_queue_id = await tryQueue(result);
    return result;
  }

  const extracted = await extract(combined.full_text, combined.source_map, deps);
  let { valid, issues } = validate(extracted);
  // Some pages read, some not (e.g. one scanned page failed): the draft is
  // incomplete, so it must go to review rather than be committed as-is.
  if (combined.errors.length) {
    issues = [...issues, ...combined.errors];
    valid = false;
  }

  // payable vs receivable: does our company show up as the buyer or the vendor
  // on this document? Falls back to "payable" when nothing matches.
  let direction: "payable" | "receivable" = "payable";
  let counterparty_name: string | null = extracted.vendor_name || extracted.buyer_name || null;
  let direction_detected = false;
  try {
    const company = await s.fetchCompanySettings(companyId);
    const guess = inferDirection(extracted.vendor_name, extracted.buyer_name, company);
    if (guess.direction) {
      direction = guess.direction;
      counterparty_name = guess.counterparty_name;
      direction_detected = true;
    }
  } catch (e) {
    console.error("ocr: company settings lookup failed", e);
  }

  // already-in-the-system check — a committed invoice with the same number
  let possible_duplicate: PossibleDuplicate | null = null;
  try {
    const matches = await s.findExistingByNumber(extracted.invoice_number || "", companyId);
    if (matches.length) {
      possible_duplicate = matches[0];
      issues = [
        `already in the system: invoice ${possible_duplicate.invoice_number}` +
          ` (${possible_duplicate.id.slice(0, 8)}) — a duplicate cannot be committed`,
        ...issues,
      ];
      valid = false;
    }
  } catch (e) {
    console.error("ocr: duplicate lookup failed", e);
  }

  const result: ExtractResult = {
    extracted_fields: extracted,
    source_map: combined.source_map,
    full_text: combined.full_text,
    possible_duplicate,
    direction,
    counterparty_name,
    direction_detected,
    valid,
    issues,
    review_queue_id: null,
  };
  if (!valid || opts.alwaysQueue) result.review_queue_id = await tryQueue(result);
  return result;
}
