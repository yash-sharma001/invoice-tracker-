/**
 * Payable-vs-receivable guess (port of ocr-service app/match.py): is *our*
 * company the buyer or the seller on this document? Compares the read
 * vendor_name / buyer_name against the company name + aliases (Admin ->
 * Company Settings). Fuzzy via a port of Python's difflib.SequenceMatcher.ratio
 * — OCR noise and "Pvt Ltd" vs "Private Limited" variants defeat plain ==.
 */

const SUFFIX_RE = /\b(pvt|p\.?v\.?t|private|ltd|limited|inc|incorporated|llp|llc|corp|corporation|co)\b\.?/gi;
const PUNCT_RE = /[^a-z0-9 ]/g;

/** SequenceMatcher ratio on normalized names. 0.82 missed "settlemint india"
 * vs "Settlemint India Services Private Limited" (0.78); suffix-stripping in
 * normalize() already guards against a too-permissive match. */
export const MATCH_THRESHOLD = 0.75;

export function normalize(name: string | null | undefined): string {
  let s = (name ?? "").toLowerCase().replace(PUNCT_RE, " ");
  s = s.replace(SUFFIX_RE, " ");
  return s.replace(/\s+/g, " ").trim();
}

/** difflib.SequenceMatcher(None, a, b).ratio() — same algorithm (incl. autojunk). */
export function sequenceRatio(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la + lb === 0) return 1.0;

  // b2j: char -> ascending indices in b; autojunk drops "popular" chars when len(b) >= 200
  const b2j = new Map<string, number[]>();
  for (let j = 0; j < lb; j++) {
    const arr = b2j.get(b[j]);
    if (arr) arr.push(j);
    else b2j.set(b[j], [j]);
  }
  if (lb >= 200) {
    const ntest = Math.floor(lb / 100) + 1;
    for (const [c, idxs] of b2j) if (idxs.length > ntest) b2j.delete(c);
  }

  const longest = (alo: number, ahi: number, blo: number, bhi: number): [number, number, number] => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (const j of b2j.get(a[i]) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = next;
    }
    // extend over (popular) elements that weren't indexed — no isjunk, so bjunk is empty
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };

  let matches = 0;
  const queue: [number, number, number, number][] = [[0, la, 0, lb]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (k) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return (2.0 * matches) / (la + lb);
}

function bestMatch(name: string | null | undefined, candidates: string[]): number {
  const norm = normalize(name);
  if (!norm) return 0;
  let best = 0;
  for (const c of candidates) {
    const cn = normalize(c);
    if (cn) best = Math.max(best, sequenceRatio(norm, cn));
  }
  return best;
}

export interface CompanyNames {
  name?: string | null;
  aliases?: string[] | null;
}

export interface DirectionGuess {
  direction: "payable" | "receivable" | null;
  counterparty_name: string | null;
  matched_as: "vendor_name" | "buyer_name" | null;
}

/** -> {direction, counterparty_name, matched_as}, or direction null when the
 * company isn't configured yet or neither side confidently matches. */
export function inferDirection(
  vendorName: string | null | undefined,
  buyerName: string | null | undefined,
  company: CompanyNames | null | undefined,
): DirectionGuess {
  const names = [company?.name, ...(company?.aliases ?? [])].filter((n): n is string => Boolean(n));
  const none: DirectionGuess = { direction: null, counterparty_name: null, matched_as: null };
  if (!names.length) return none;

  const vendorScore = bestMatch(vendorName, names);
  const buyerScore = bestMatch(buyerName, names);
  if (vendorScore < MATCH_THRESHOLD && buyerScore < MATCH_THRESHOLD) return none;

  // we're the seller -> money is coming in -> receivable; counterparty is the buyer
  if (vendorScore >= buyerScore) return { direction: "receivable", counterparty_name: buyerName ?? null, matched_as: "vendor_name" };
  // we're the buyer -> money is going out -> payable; counterparty is the vendor
  return { direction: "payable", counterparty_name: vendorName ?? null, matched_as: "buyer_name" };
}
