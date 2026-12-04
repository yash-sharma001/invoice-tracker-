/** Knobs — same names/defaults as services/ocr-service/app/config.py. Read
 * lazily so tests (and Vercel env changes) don't need a module reload. */
const num = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && (process.env[k] ?? "").trim() !== "" ? v : d;
};

export const ocrConfig = () => ({
  /** page-level source detection: shorter text layers count as "no text" */
  minTextChars: num("OCR_MIN_TEXT_CHARS", 50),
  maxPages: num("OCR_MAX_PAGES", 10),
  /** validation thresholds */
  confFinancial: num("OCR_CONF_FINANCIAL", 0.92),
  confOther: num("OCR_CONF_OTHER", 0.8),
  arithmeticTolerance: num("OCR_ARITHMETIC_TOLERANCE", 0.01),
  /**
   * Page confidence recorded for a page the vision model transcribed. Plays
   * the role PaddleOCR's avg recognition score used to: OCR-sourced field
   * confidences are capped at it. A vision LLM gives no per-token score, so
   * this is a fixed prior — 0.95 lets a clean scan pass the 0.92 financial
   * bar with the LLM extractor; lower it to send every scan to review.
   */
  visionConfidence: num("OCR_VISION_CONFIDENCE", 0.95),
  /** Largest image (bytes) sent to the vision model — Groq caps base64 images at 4 MB. */
  maxVisionImageBytes: num("OCR_MAX_VISION_IMAGE_BYTES", 3_500_000),
  /** Longest side a scanned PDF page image is downscaled to before the vision call. */
  visionMaxSide: num("OCR_VISION_MAX_SIDE", 2000),
});
