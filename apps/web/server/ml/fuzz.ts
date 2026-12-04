/**
 * The three rapidfuzz (v3, default processor=None) scorers the duplicate
 * model's features use — fuzz.ratio, fuzz.partial_ratio, fuzz.token_sort_ratio.
 * Indel (LCS) based, on Unicode code points like Python strings. Inputs are
 * short invoice numbers, so plain O(n*m) DP / brute-force windows are fine.
 */

function lcs(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let prev = new Uint16Array(b.length + 1);
  let cur = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/** Normalized Indel similarity, scaled 0..100 — rapidfuzz computes it as
 * 100 * (1 - dist / lensum), and we keep that exact float expression. */
function indelRatio(a: string[], b: string[]): number {
  const lensum = a.length + b.length;
  if (lensum === 0) return 100;
  const dist = lensum - 2 * lcs(a, b);
  return 100 * (1 - dist / lensum);
}

export function ratio(s1: string, s2: string): number {
  return indelRatio(Array.from(s1), Array.from(s2));
}

function partialImpl(short: string[], long: string[]): number {
  const m = short.length;
  const n = long.length;
  let best = 0;
  for (let i = 1; i < m; i++) best = Math.max(best, indelRatio(short, long.slice(0, i)));
  for (let i = 0; i <= n - m; i++) best = Math.max(best, indelRatio(short, long.slice(i, i + m)));
  for (let i = n - m + 1; i < n; i++) best = Math.max(best, indelRatio(short, long.slice(i)));
  return best;
}

export function partialRatio(s1: string, s2: string): number {
  let a = Array.from(s1);
  let b = Array.from(s2);
  if (a.length > b.length) [a, b] = [b, a];
  if (!a.length) return b.length ? 0 : 100;
  let best = partialImpl(a, b);
  if (a.length === b.length && best < 100) best = Math.max(best, partialImpl(b, a));
  return best;
}

function sortTokens(s: string): string {
  const toks = s.split(/\s+/).filter(Boolean);
  return toks.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).join(" ");
}

export function tokenSortRatio(s1: string, s2: string): number {
  return ratio(sortTokens(s1), sortTokens(s2));
}
