/**
 * Minimal XGBoost inference + exact TreeSHAP over the JSON exported by
 * export/export_models.py. Pure, synchronous, no deps.
 *
 * Fidelity notes (so outputs match the Python service to float32 precision):
 *  - splits compare float32(x) < float32(threshold), like XGBoost;
 *  - the margin is accumulated in float32 starting from base_margin, and the
 *    logistic transform is rounded to float32, like XGBoost's CPU predictor;
 *  - TreeSHAP is the path-dependent algorithm (Lundberg et al. 2018, Alg. 2)
 *    that shap.TreeExplainer runs by default for XGBoost models with no
 *    background data — node covers come from the model's sum_hessian.
 */

export interface ExportedTree {
  l: number[];
  r: number[];
  f: number[];
  t: number[];
  c?: number[];
}

export interface ExportedBooster {
  objective: "binary:logistic" | "reg:squarederror" | string;
  base_margin: number;
  trees: ExportedTree[];
}

interface Tree {
  l: Int32Array;
  r: Int32Array;
  f: Int32Array;
  t: Float32Array; // threshold (internal) or leaf value (leaf), as float32
  c: Float64Array | null;
}

export class Booster {
  readonly objective: string;
  readonly baseMargin: number;
  private readonly trees: Tree[];
  readonly nFeatures: number;

  constructor(b: ExportedBooster) {
    this.objective = b.objective;
    this.baseMargin = b.base_margin;
    this.trees = b.trees.map((t) => ({
      l: Int32Array.from(t.l),
      r: Int32Array.from(t.r),
      f: Int32Array.from(t.f),
      t: Float32Array.from(t.t),
      c: t.c ? Float64Array.from(t.c) : null,
    }));
    let maxF = 0;
    for (const t of this.trees) for (let i = 0; i < t.f.length; i++) if (t.l[i] !== -1) maxF = Math.max(maxF, t.f[i]);
    this.nFeatures = maxF + 1;
  }

  /** Raw score (log-odds for binary:logistic). */
  margin(x: ArrayLike<number>): number {
    const x32 = Float32Array.from(x as ArrayLike<number>);
    let sum = Math.fround(this.baseMargin);
    for (const t of this.trees) {
      let n = 0;
      while (t.l[n] !== -1) n = x32[t.f[n]] < t.t[n] ? t.l[n] : t.r[n];
      sum = Math.fround(sum + t.t[n]);
    }
    return sum;
  }

  /** predict_proba(x)[1] for a classifier, predict(x) for a regressor. */
  predict(x: ArrayLike<number>): number {
    const m = this.margin(x);
    if (this.objective === "binary:logistic") return Math.fround(1 / (1 + Math.exp(-m)));
    return m;
  }

  /** Exact path-dependent TreeSHAP values in margin space, one per feature
   * (length = x.length). Sum + expected value == margin. */
  shap(x: ArrayLike<number>): number[] {
    const x32 = Float32Array.from(x as ArrayLike<number>);
    const phi = new Float64Array(x32.length);
    for (const t of this.trees) {
      if (!t.c) throw new Error("booster was exported without covers; TreeSHAP unavailable");
      treeShap(t, x32, phi);
    }
    return Array.from(phi);
  }
}

// ---- TreeSHAP ---------------------------------------------------------------

interface PathEl {
  d: number; // feature index (-1 for the root dummy)
  z: number; // zero fraction
  o: number; // one fraction
  w: number; // permutation weight
}

function extendPath(path: PathEl[], pz: number, po: number, pi: number): PathEl[] {
  const l = path.length;
  const m: PathEl[] = path.map((e) => ({ ...e }));
  m.push({ d: pi, z: pz, o: po, w: l === 0 ? 1 : 0 });
  for (let i = l - 1; i >= 0; i--) {
    m[i + 1].w += (po * m[i].w * (i + 1)) / (l + 1);
    m[i].w = (pz * m[i].w * (l - i)) / (l + 1);
  }
  return m;
}

function unwindPath(path: PathEl[], i: number): PathEl[] {
  const m: PathEl[] = path.map((e) => ({ ...e }));
  const l = m.length - 1;
  const o = m[i].o;
  const z = m[i].z;
  let n = m[l].w;
  for (let j = l - 1; j >= 0; j--) {
    if (o !== 0) {
      const tmp = m[j].w;
      m[j].w = (n * (l + 1)) / ((j + 1) * o);
      n = tmp - (m[j].w * z * (l - j)) / (l + 1);
    } else {
      m[j].w = (m[j].w * (l + 1)) / (z * (l - j));
    }
  }
  for (let j = i; j < l; j++) {
    m[j].d = m[j + 1].d;
    m[j].z = m[j + 1].z;
    m[j].o = m[j + 1].o;
  }
  m.pop();
  return m;
}

function unwoundPathSum(m: PathEl[], i: number): number {
  const l = m.length - 1;
  const o = m[i].o;
  const z = m[i].z;
  let next = m[l].w;
  let total = 0;
  for (let j = l - 1; j >= 0; j--) {
    if (o !== 0) {
      const tmp = (next * (l + 1)) / ((j + 1) * o);
      total += tmp;
      next = m[j].w - tmp * z * ((l - j) / (l + 1));
    } else {
      total += m[j].w / z / ((l - j) / (l + 1));
    }
  }
  return total;
}

function treeShap(t: Tree, x: Float32Array, phi: Float64Array): void {
  const cover = t.c!;
  const recurse = (j: number, path: PathEl[], pz: number, po: number, pi: number) => {
    let m = extendPath(path, pz, po, pi);
    if (t.l[j] === -1) {
      const v = t.t[j];
      for (let i = 1; i < m.length; i++) {
        const w = unwoundPathSum(m, i);
        phi[m[i].d] += w * (m[i].o - m[i].z) * v;
      }
      return;
    }
    const d = t.f[j];
    const goLeft = x[d] < t.t[j];
    const hot = goLeft ? t.l[j] : t.r[j];
    const cold = goLeft ? t.r[j] : t.l[j];
    let iz = 1;
    let io = 1;
    let k = -1;
    for (let q = 1; q < m.length; q++) if (m[q].d === d) { k = q; break; }
    if (k !== -1) {
      iz = m[k].z;
      io = m[k].o;
      m = unwindPath(m, k);
    }
    recurse(hot, m, (iz * cover[hot]) / cover[j], io, d);
    recurse(cold, m, (iz * cover[cold]) / cover[j], 0, d);
  };
  recurse(0, [], 1, 1, -1);
}
