/**
 * Page-level source detection (port of ocr-service app/routing.py).
 *
 * For PDFs, decide *per page* whether it has a real, usable text layer — some
 * scanners embed a low-quality invisible OCR layer that a naive `text.length > 0`
 * check would wrongly treat as digital, so we also run a garbled-text heuristic.
 */
import { ocrConfig } from "./config";

// A "clean" word for invoice text: letters/digits plus the punctuation that
// legitimately appears in vendor names, invoice numbers, money and dates.
const CLEAN_WORD = /^[A-Za-z0-9.,:;/#&()'"%+*\-₹$£€@]+$/;
const ALPHA = /\p{L}/u;
// Python's str.isprintable(): false for control/format/unassigned/private-use
// chars and every separator except the ASCII space.
const NON_PRINTABLE = /[\p{C}\p{Z}]/u;

export function isRealText(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  const chars = Array.from(t);
  if (chars.length < ocrConfig().minTextChars) return false;
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const alphaRatio = chars.filter((c) => ALPHA.test(c)).length / chars.length;
  const avgWordLen = words.reduce((n, w) => n + Array.from(w).length, 0) / words.length;
  const gibberishRatio = words.filter((w) => !CLEAN_WORD.test(w)).length / words.length;
  const printableRatio =
    chars.filter((c) => c === " " || /\s/.test(c) || !NON_PRINTABLE.test(c)).length / chars.length;
  return alphaRatio > 0.5 && avgWordLen > 2 && gibberishRatio < 0.3 && printableRatio > 0.95;
}

export function isPdf(raw: Uint8Array, contentType?: string | null): boolean {
  if (contentType && contentType.toLowerCase().includes("pdf")) return true;
  return raw.length >= 5 && String.fromCharCode(...raw.subarray(0, 5)) === "%PDF-";
}

export type ImageKind = "png" | "jpeg" | "webp" | "gif" | "tiff" | "unknown";

/** Sniff the image format from magic bytes (content-type as a fallback). */
export function imageKind(raw: Uint8Array, contentType?: string | null): ImageKind {
  const b = raw;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "webp";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif";
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 0x2a)) return "tiff";
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("png")) return "png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpeg";
  if (ct.includes("webp")) return "webp";
  if (ct.includes("tif")) return "tiff";
  return "unknown";
}
