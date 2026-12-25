// Vessel-tree extraction from a contrast CT angiogram: centrelines, radii, outlets; and the reduction
// of that to a tree of rigid tubes.
//
//  1. light Gaussian smoothing; background (soft tissue) and lumen levels from the volume and the seed
//  2. region growing from the seed above a low threshold, refusing every voxel whose steepest-ascent
//     path climbs to bone intensity (a watershed test: the partial-volume shell around bone, which has
//     vessel-like intensity, belongs to the bone's basin and is never entered)
//  3. Euclidean distance transform of the region, a centre-seeking minimum-cost-path tree from the seed
//     (Dijkstra), and TEASAR-style branch picking: farthest remaining voxel, path back to the skeleton,
//     invalidate everything within a ball around the new path
//  4. sub-voxel work in patient space: smoothing, re-centring and radius by rays in the plane across the
//     vessel (half-maximum crossing, corrected for the measured blur), end caps trimmed and re-extended.

type Vec3 = [number, number, number];
export interface VolumeRef { raw: string; dtype: string; dims: [number, number, number]; ijkToRAS: number[][] }
export interface Branch { points: Vec3[]; radii: number[] }
export interface Extracted { branches: Branch[]; outlets: Vec3[]; inlet?: Vec3; [k: string]: unknown }

const DEBUG = !!Deno.env.get("EXTRACT_DEBUG");
const opt = (name: string, dflt: number) => Number(Deno.env.get(name) ?? dflt);

function loadVolume(v: VolumeRef): Float32Array {
  const bytes = Deno.readFileSync(v.raw), n = v.dims[0] * v.dims[1] * v.dims[2];
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  switch (v.dtype) {
    case "float32": return new Float32Array(buf, 0, n);
    case "uint8": return Float32Array.from(new Uint8Array(buf, 0, n));
    case "int16": return Float32Array.from(new Int16Array(buf, 0, n));
    case "uint16": return Float32Array.from(new Uint16Array(buf, 0, n));
    case "float64": return Float32Array.from(new Float64Array(buf, 0, n));
    default: throw new Error(`unsupported dtype ${v.dtype}`);
  }
}

function invert4(m: number[][]): number[][] {
  const a = m.map((r) => r.slice()), n = 4, inv = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => i === j ? 1 : 0));
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]]; [inv[c], inv[p]] = [inv[p], inv[c]];
    const d = a[c][c];
    for (let j = 0; j < n; j++) { a[c][j] /= d; inv[c][j] /= d; }
    for (let r = 0; r < n; r++) if (r !== c) { const f = a[r][c]; for (let j = 0; j < n; j++) { a[r][j] -= f * a[c][j]; inv[r][j] -= f * inv[c][j]; } }
  }
  return inv;
}

/** Separable Gaussian, in place, sigma in voxels, edges replicated. */
function smooth(data: Float32Array, dims: number[], sigma: number) {
  if (!(sigma > 0)) return;
  const R = Math.max(1, Math.ceil(3 * sigma)), ker = new Float32Array(2 * R + 1);
  let s = 0;
  for (let i = -R; i <= R; i++) { ker[i + R] = Math.exp(-0.5 * i * i / (sigma * sigma)); s += ker[i + R]; }
  for (let i = 0; i < ker.length; i++) ker[i] /= s;
  const [ni, nj, nk] = dims, strides = [1, ni, ni * nj];
  for (let ax = 0; ax < 3; ax++) {
    const len = dims[ax], st = strides[ax], line = new Float32Array(len);
    const [o1, o2] = [0, 1, 2].filter((a) => a !== ax);
    for (let b = 0; b < dims[o2]; b++) for (let a = 0; a < dims[o1]; a++) {
      const base = a * strides[o1] + b * strides[o2];
      for (let i = 0; i < len; i++) line[i] = data[base + i * st];
      for (let i = 0; i < len; i++) {
        let acc = 0;
        for (let k = -R; k <= R; k++) { const q = i + k; acc += ker[k + R] * line[q < 0 ? 0 : q >= len ? len - 1 : q]; }
        data[base + i * st] = acc;
      }
    }
  }
}

/** Squared Euclidean distance transform (Felzenszwalb), anisotropic spacing. f: 0 on background, Infinity inside. */
function edt(f: Float64Array, dims: number[], spacing: number[]) {
  const strides = [1, dims[0], dims[0] * dims[1]];
  const BIG = 1e20;
  for (let i = 0; i < f.length; i++) if (f[i] > BIG) f[i] = BIG;
  for (let ax = 0; ax < 3; ax++) {
    const n = dims[ax], st = strides[ax], w2 = spacing[ax] * spacing[ax];
    const g = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
    const [o1, o2] = [0, 1, 2].filter((a) => a !== ax);
    for (let b = 0; b < dims[o2]; b++) for (let a = 0; a < dims[o1]; a++) {
      const base = a * strides[o1] + b * strides[o2];
      for (let i = 0; i < n; i++) g[i] = f[base + i * st];
      let k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
      for (let q = 1; q < n; q++) {
        let s: number;
        while (true) {
          const p = v[k];
          s = ((g[q] + w2 * q * q) - (g[p] + w2 * p * p)) / (2 * w2 * (q - p));
          if (s <= z[k] && k > 0) k--; else break;
        }
        k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
      }
      k = 0;
      for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; const p = v[k]; d[q] = w2 * (q - p) * (q - p) + g[p]; }
      for (let i = 0; i < n; i++) f[base + i * st] = d[i];
    }
  }
}

class Heap {
  keys: Float64Array; vals: Int32Array; n = 0;
  constructor(cap: number) { this.keys = new Float64Array(cap); this.vals = new Int32Array(cap); }
  push(key: number, val: number) {
    if (this.n === this.keys.length) { const k = new Float64Array(this.n * 2); k.set(this.keys); this.keys = k; const v = new Int32Array(this.n * 2); v.set(this.vals); this.vals = v; }
    let i = this.n++;
    const K = this.keys, V = this.vals;
    while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= key) break; K[i] = K[p]; V[i] = V[p]; i = p; }
    K[i] = key; V[i] = val;
  }
  pop(): [number, number] {
    const K = this.keys, V = this.vals, top: [number, number] = [K[0], V[0]];
    const key = K[--this.n], val = V[this.n];
    let i = 0;
    while (true) {
      let c = 2 * i + 1;
      if (c >= this.n) break;
      if (c + 1 < this.n && K[c + 1] < K[c]) c++;
      if (K[c] >= key) break;
      K[i] = K[c]; V[i] = V[c]; i = c;
    }
    K[i] = key; V[i] = val;
    return top;
  }
}

function erf(x: number): number {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x));
}
/** Profile across a disc of radius r (in units of the blur sigma) blurred by a unit Gaussian, at distance rho. */
function discProfile(r: number, rho: number): number {
  const N = 64; let acc = 0;
  for (let i = 0; i < N; i++) {
    const x = -r + (i + 0.5) * 2 * r / N, h = Math.sqrt(Math.max(r * r - x * x, 0));
    acc += Math.exp(-0.5 * (x - rho) * (x - rho)) * erf(h / Math.SQRT2);
  }
  return acc * (2 * r / N) / Math.sqrt(2 * Math.PI);
}
/** Table for a disc blurred by a unit Gaussian, against its true radius r (in sigmas): the radius where the
 *  profile falls to half its peak, and the distance between the 75% and 25% levels (the edge width). */
function halfMaxTable(): { r: number[]; hm: number[]; w: number[] } {
  const r: number[] = [], hm: number[] = [], w: number[] = [];
  const level = (x: number, frac: number) => {
    const target = frac * discProfile(x, 0);
    let lo = 0, hi = x + 5;
    for (let it = 0; it < 40; it++) { const mid = 0.5 * (lo + hi); if (discProfile(x, mid) > target) lo = mid; else hi = mid; }
    return 0.5 * (lo + hi);
  };
  for (let x = 0.3; x <= 8.001; x += 0.1) { r.push(x); hm.push(level(x, 0.5)); w.push(level(x, 0.25) - level(x, 0.75)); }
  return { r, hm, w };
}
let HM: { r: number[]; hm: number[]; w: number[] } | undefined;
/** True radius from the measured half-of-peak radius and the blur sigma. */
function trueRadius(rhm: number, sigma: number): number {
  if (!(sigma > 0)) return rhm;
  HM ??= halfMaxTable();
  const x = rhm / sigma, { r, hm } = HM;
  if (x >= hm[hm.length - 1]) return rhm; // thick vessel: no bias
  if (x <= hm[0]) return r[0] * sigma;
  let i = 1; while (hm[i] < x) i++;
  const f = (x - hm[i - 1]) / (hm[i] - hm[i - 1]);
  return (r[i - 1] + f * (r[i] - r[i - 1])) * sigma;
}
/** Blur sigma from one cross-section: its half-of-peak radius and its edge width fix both the vessel's radius
 *  and the blur (the ratio width / radius falls steadily as the vessel gets thicker relative to the blur). */
function sigmaFrom(rhm: number, width: number): number {
  HM ??= halfMaxTable();
  const { hm, w } = HM, ratio = width / rhm, n = hm.length;
  if (ratio <= w[n - 1] / hm[n - 1]) return width / w[n - 1];
  for (let i = n - 2; i >= 0; i--) {
    const q0 = w[i] / hm[i], q1 = w[i + 1] / hm[i + 1];
    if (ratio <= q0) { const f = (ratio - q1) / (q0 - q1 || 1); return rhm / (hm[i + 1] + f * (hm[i] - hm[i + 1])); }
  }
  return rhm / hm[0];
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => { const l = norm(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function median(v: number[]): number { if (!v.length) return NaN; const s = v.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]); }

/** Resample a polyline at a fixed spacing (the last point is kept). */
function resample(p: Vec3[], ds: number): Vec3[] {
  if (p.length < 2) return p.slice();
  let total = 0; for (let i = 1; i < p.length; i++) total += dist(p[i], p[i - 1]);
  const n = Math.max(1, Math.ceil(total / ds)), step = total / n, out: Vec3[] = [p[0]];
  let seg = 0, acc = 0, segLen = dist(p[1], p[0]);
  for (let k = 1; k < n; k++) {
    const target = k * step;
    while (acc + segLen < target && seg < p.length - 2) { acc += segLen; seg++; segLen = dist(p[seg + 1], p[seg]); }
    const f = segLen > 0 ? (target - acc) / segLen : 0;
    out.push(add(p[seg], sub(p[seg + 1], p[seg]), f));
  }
  out.push(p[p.length - 1]);
  return out;
}
/** Binomial smoothing along a polyline with both ends held. */
function smoothLine(p: Vec3[], passes: number): Vec3[] {
  let a = p.map((q) => q.slice() as Vec3);
  for (let it = 0; it < passes; it++) {
    const b = a.map((q) => q.slice() as Vec3);
    for (let i = 1; i < a.length - 1; i++) for (let c = 0; c < 3; c++) b[i][c] = 0.25 * a[i - 1][c] + 0.5 * a[i][c] + 0.25 * a[i + 1][c];
    a = b;
  }
  return a;
}

export function extract(inp: { volume: VolumeRef; seed: Vec3 }): Extracted {
  const T0 = performance.now();
  const log = (s: string) => console.log(`extract [${((performance.now() - T0) / 1000).toFixed(1)}s] ${s}`);
  const dims = inp.volume.dims, [ni, nj, nk] = dims, n = ni * nj * nk, nij = ni * nj;
  const M = inp.volume.ijkToRAS, Mi = invert4(M);
  const toRAS = (i: number, j: number, k: number): Vec3 => [M[0][0] * i + M[0][1] * j + M[0][2] * k + M[0][3], M[1][0] * i + M[1][1] * j + M[1][2] * k + M[1][3], M[2][0] * i + M[2][1] * j + M[2][2] * k + M[2][3]];
  const toIJK = (p: Vec3): Vec3 => [Mi[0][0] * p[0] + Mi[0][1] * p[1] + Mi[0][2] * p[2] + Mi[0][3], Mi[1][0] * p[0] + Mi[1][1] * p[1] + Mi[1][2] * p[2] + Mi[1][3], Mi[2][0] * p[0] + Mi[2][1] * p[1] + Mi[2][2] * p[2] + Mi[2][3]];
  const spacing = [0, 1, 2].map((c) => Math.hypot(M[0][c], M[1][c], M[2][c]));
  const vox = Math.cbrt(spacing[0] * spacing[1] * spacing[2]), voxMin = Math.min(...spacing);
  const img = loadVolume(inp.volume);
  smooth(img, dims, opt("EXTRACT_SIGMA", 0.6));
  const idx = (i: number, j: number, k: number) => i + ni * j + nij * k;
  /** Trilinear sample at continuous ijk; outside the volume the nearest voxel. */
  const sampleIJK = (x: number, y: number, z: number): number => {
    x = x < 0 ? 0 : x > ni - 1 ? ni - 1 : x; y = y < 0 ? 0 : y > nj - 1 ? nj - 1 : y; z = z < 0 ? 0 : z > nk - 1 ? nk - 1 : z;
    const i0 = Math.min(Math.floor(x), ni - 2 < 0 ? 0 : ni - 2), j0 = Math.min(Math.floor(y), nj - 2 < 0 ? 0 : nj - 2), k0 = Math.min(Math.floor(z), nk - 2 < 0 ? 0 : nk - 2);
    const fx = x - i0, fy = y - j0, fz = z - k0, b = i0 + ni * j0 + nij * k0;
    const di = ni > 1 ? 1 : 0, dj = nj > 1 ? ni : 0, dk = nk > 1 ? nij : 0;
    const c00 = img[b] * (1 - fx) + img[b + di] * fx, c10 = img[b + dj] * (1 - fx) + img[b + dj + di] * fx;
    const c01 = img[b + dk] * (1 - fx) + img[b + dk + di] * fx, c11 = img[b + dk + dj] * (1 - fx) + img[b + dk + dj + di] * fx;
    return (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
  };
  const sampleRAS = (p: Vec3) => { const q = toIJK(p); return sampleIJK(q[0], q[1], q[2]); };
  const insideVolume = (p: Vec3) => { const q = toIJK(p); return q[0] >= -0.5 && q[1] >= -0.5 && q[2] >= -0.5 && q[0] <= ni - 0.5 && q[1] <= nj - 0.5 && q[2] <= nk - 0.5; };

  // ---- levels
  const sampleStep = Math.max(1, Math.floor(n / 200000)), sm: number[] = [];
  for (let i = 0; i < n; i += sampleStep) sm.push(img[i]);
  let B = median(sm);
  const sq = toIJK(inp.seed);
  let si = Math.round(sq[0]), sj = Math.round(sq[1]), sk = Math.round(sq[2]);
  si = Math.min(Math.max(si, 0), ni - 1); sj = Math.min(Math.max(sj, 0), nj - 1); sk = Math.min(Math.max(sk, 0), nk - 1);
  const near: number[] = [];
  for (let dk = -2; dk <= 2; dk++) for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) {
    if (di * di + dj * dj + dk * dk > 5) continue;
    const i = si + di, j = sj + dj, k = sk + dk;
    if (i < 0 || j < 0 || k < 0 || i >= ni || j >= nj || k >= nk) continue;
    near.push(img[idx(i, j, k)]);
  }
  near.sort((a, b) => a - b);
  let L = near[Math.floor(near.length * 0.75)];
  if (!(L > B + 50)) L = Math.max(img[idx(si, sj, sk)], B + 250);
  // the background is the soft tissue: if the volume is mostly something else (air), look only at values
  // between air and the lumen
  { const soft = sm.filter((v) => v > -200 && v < L - 100); if (soft.length >= 0.02 * sm.length && Math.abs(median(soft) - B) > 60) B = median(soft); }
  const Tbone = Math.max(L + opt("EXTRACT_BONE_MARGIN", 130), 570);
  const Tlow = B + opt("EXTRACT_LOW", 0.3) * (Math.min(L, 450) - B);
  log(`dims ${dims} spacing ${spacing.map((s) => s.toFixed(3))} background ${B.toFixed(0)} lumen ${L.toFixed(0)} thresholds ${Tlow.toFixed(0)}..${Tbone.toFixed(0)}`);

  // ---- region growing with the bone-basin test
  const label = new Uint8Array(n); // 0 unknown, 1 climbs to a vessel-like maximum, 2 climbs to bone
  const off26: number[][] = [];
  for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if (di || dj || dk) off26.push([di, dj, dk, Math.hypot((M[0][0] * di + M[0][1] * dj + M[0][2] * dk), (M[1][0] * di + M[1][1] * dj + M[1][2] * dk), (M[2][0] * di + M[2][1] * dj + M[2][2] * dk))]);
  // Does the steep way up from this voxel lead into bone? The partial-volume shell round a bone has vessel-like
  // intensity, but it lies on a steep slope that reaches bone intensity within a few voxels; a lumen voxel,
  // even one with bone close by, sits on a plateau (or on the slope up to its own vessel's plateau).
  const climbMax = opt("EXTRACT_CLIMB", 3.5) * vox, slopeMin = opt("EXTRACT_SLOPE", 0.2) * (L - B) / vox;
  const basin = (v0: number): number => {
    if (label[v0]) return label[v0];
    let v = v0, travelled = 0, result = 1;
    while (true) {
      const val = img[v];
      if (val >= Tbone) { result = 2; break; }
      if (travelled > climbMax) break;
      const k = Math.floor(v / nij), j = Math.floor((v - k * nij) / ni), i = v - k * nij - j * ni;
      let best = -1, bestSlope = slopeMin, bestLen = 0;
      for (const o of off26) {
        const a = i + o[0], b = j + o[1], c = k + o[2];
        if (a < 0 || b < 0 || c < 0 || a >= ni || b >= nj || c >= nk) continue;
        const w = a + ni * b + nij * c, slope = (img[w] - val) / o[3];
        if (slope > bestSlope) { best = w; bestSlope = slope; bestLen = o[3]; }
      }
      if (best < 0) break;
      v = best; travelled += bestLen;
    }
    label[v0] = result;
    return result;
  };
  // seed: if it is not on bright lumen, take the brightest non-bone voxel close by
  let seedV = idx(si, sj, sk);
  if (!(img[seedV] >= Tlow && img[seedV] < Tbone)) {
    let best = -Infinity;
    for (let dk = -3; dk <= 3; dk++) for (let dj = -3; dj <= 3; dj++) for (let di = -3; di <= 3; di++) {
      const i = si + di, j = sj + dj, k = sk + dk;
      if (i < 0 || j < 0 || k < 0 || i >= ni || j >= nj || k >= nk) continue;
      const v = img[idx(i, j, k)];
      if (v < Tbone && v > best) { best = v; seedV = idx(i, j, k); }
    }
  }
  const inMask = new Int32Array(n).fill(-1);
  const region: number[] = [seedV];
  inMask[seedV] = 0; label[seedV] = 1;
  const off6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  let lo = [ni, nj, nk], hi = [0, 0, 0];
  for (let head = 0; head < region.length; head++) {
    const v = region[head], k = Math.floor(v / nij), j = Math.floor((v - k * nij) / ni), i = v - k * nij - j * ni;
    if (i < lo[0]) lo[0] = i; if (j < lo[1]) lo[1] = j; if (k < lo[2]) lo[2] = k;
    if (i > hi[0]) hi[0] = i; if (j > hi[1]) hi[1] = j; if (k > hi[2]) hi[2] = k;
    for (const o of off6) {
      const a = i + o[0], b = j + o[1], c = k + o[2];
      if (a < 0 || b < 0 || c < 0 || a >= ni || b >= nj || c >= nk) continue;
      const w = a + ni * b + nij * c;
      if (inMask[w] >= 0 || img[w] < Tlow || img[w] >= Tbone) continue;
      if (basin(w) !== 1) continue;
      inMask[w] = region.length; region.push(w);
    }
  }
  const m = region.length;
  log(`region ${m} voxels, bbox ${lo}..${hi}`);

  // ---- distance transform inside the padded bounding box (outside the volume is not background)
  const pad = 2;
  lo = lo.map((v) => Math.max(0, v - pad)); hi = hi.map((v, c) => Math.min(dims[c] - 1, v + pad));
  const cd = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
  const f = new Float64Array(cd[0] * cd[1] * cd[2]);
  for (let k = 0; k < cd[2]; k++) for (let j = 0; j < cd[1]; j++) for (let i = 0; i < cd[0]; i++) f[i + cd[0] * (j + cd[1] * k)] = inMask[idx(i + lo[0], j + lo[1], k + lo[2])] >= 0 ? Infinity : 0;
  edt(f, cd, spacing);
  const DT = new Float32Array(m), ijk = new Int32Array(m * 3);
  for (let r = 0; r < m; r++) {
    const v = region[r], k = Math.floor(v / nij), j = Math.floor((v - k * nij) / ni), i = v - k * nij - j * ni;
    ijk[3 * r] = i; ijk[3 * r + 1] = j; ijk[3 * r + 2] = k;
    DT[r] = Math.min(Math.sqrt(f[(i - lo[0]) + cd[0] * ((j - lo[1]) + cd[1] * (k - lo[2]))]), 1e6);
  }

  // ---- centre-seeking minimum-cost-path tree from the seed
  const P = opt("EXTRACT_POWER", 4);
  const cost = new Float32Array(m);
  for (let r = 0; r < m; r++) cost[r] = Math.pow(vox / Math.max(DT[r], 0.5 * vox), P) + 1e-3;
  const dcost = new Float64Array(m).fill(Infinity), parent = new Int32Array(m).fill(-1), plen = new Float32Array(m);
  const heap = new Heap(m + 16);
  dcost[0] = 0; heap.push(0, 0);
  const done = new Uint8Array(m);
  while (heap.n) {
    const [key, r] = heap.pop();
    if (done[r] || key > dcost[r]) continue;
    done[r] = 1;
    const i = ijk[3 * r], j = ijk[3 * r + 1], k = ijk[3 * r + 2];
    for (const o of off26) {
      const a = i + o[0], b = j + o[1], c = k + o[2];
      if (a < 0 || b < 0 || c < 0 || a >= ni || b >= nj || c >= nk) continue;
      const w = inMask[a + ni * b + nij * c];
      if (w < 0 || done[w]) continue;
      const nd = key + 0.5 * (cost[r] + cost[w]) * o[3];
      if (nd < dcost[w]) { dcost[w] = nd; parent[w] = r; plen[w] = plen[r] + o[3]; heap.push(nd, w); }
    }
  }

  // ---- TEASAR-style branch picking
  const order = Array.from({ length: m }, (_, r) => r).sort((a, b) => plen[b] - plen[a]);
  const valid = new Uint8Array(m).fill(1), onSkel = new Uint8Array(m);
  const ballScale = opt("EXTRACT_BALL", 1.5), ballConst = opt("EXTRACT_BALL_CONST", 2.5) * vox;
  const invalidate = (r: number) => {
    const R = ballScale * DT[r] + ballConst, R2 = R * R;
    const i = ijk[3 * r], j = ijk[3 * r + 1], k = ijk[3 * r + 2];
    const ri = Math.ceil(R / spacing[0]), rj = Math.ceil(R / spacing[1]), rk = Math.ceil(R / spacing[2]);
    for (let c = Math.max(0, k - rk); c <= Math.min(nk - 1, k + rk); c++) for (let b = Math.max(0, j - rj); b <= Math.min(nj - 1, j + rj); b++) {
      const dj = (b - j) * spacing[1], dk = (c - k) * spacing[2], rest = R2 - dj * dj - dk * dk;
      if (rest < 0) continue;
      const w = Math.floor(Math.sqrt(rest) / spacing[0]);
      for (let a = Math.max(0, i - w); a <= Math.min(ni - 1, i + w); a++) { const q = inMask[a + ni * b + nij * c]; if (q >= 0) valid[q] = 0; }
    }
  };
  interface Path { vox: number[]; parentPath: number; attach: number }
  const paths: Path[] = [];
  const pathOf = new Int32Array(m).fill(-1);
  const minBranch = opt("EXTRACT_MIN_BRANCH", 4) * vox, minBranchScale = opt("EXTRACT_MIN_BRANCH_SCALE", 1.6);
  for (const tip of order) {
    if (!valid[tip]) continue;
    const chain: number[] = [];
    let r = tip;
    while (r >= 0 && !onSkel[r]) { chain.push(r); r = parent[r]; }
    const first = paths.length === 0;
    if (!first) {
      // a branch must stand clear of the vessel it leaves: longer than that vessel's radius by a margin
      const newLen = plen[tip] - plen[r];
      if (newLen < minBranchScale * DT[r] + minBranch) { for (const q of chain) valid[q] = 0; continue; }
      // lumen behind the seed is the vessel's own stump, not a branch: the seed is at the inlet
      if (plen[r] < 2 * DT[r] && opt("EXTRACT_ROOT_STUB", 1)) { for (const q of chain) { valid[q] = 0; invalidate(q); } continue; }
    }
    for (const q of chain) { onSkel[q] = 1; pathOf[q] = paths.length; }
    for (const q of chain) invalidate(q);
    chain.reverse(); // proximal -> distal
    paths.push({ vox: chain, parentPath: first ? -1 : pathOf[r], attach: first ? -1 : r });
    if (first) { onSkel[0] = 1; }
  }
  log(`${paths.length} paths: ${paths.map((p) => p.vox.length).join(" ")}`);

  // ---- sub-voxel geometry in patient space
  const ds = 0.5 * voxMin;
  const posOf = (r: number): Vec3 => toRAS(ijk[3 * r], ijk[3 * r + 1], ijk[3 * r + 2]);
  const NR = 16;
  /** Rays in the plane across the vessel at p: half-of-peak radius, centre offset, edge widths, and whether
   *  the cross-section is a clean single lumen (every ray ends, none much longer than the rest). */
  const probe = (p: Vec3, tangent: Vec3, rGuess: number, peak: number) => {
    const t = unit(tangent);
    const e: Vec3 = Math.abs(t[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
    const u = unit(cross(t, e)), w = cross(t, u);
    const half = B + 0.5 * (peak - B), q25 = B + 0.25 * (peak - B), q75 = B + 0.75 * (peak - B);
    const maxR = 2.5 * rGuess + 4 * vox, step = 0.25 * voxMin;
    const d = new Float64Array(NR).fill(NaN), widths: number[] = [];
    for (let a = 0; a < NR; a++) {
      const th = 2 * Math.PI * a / NR, dir: Vec3 = [u[0] * Math.cos(th) + w[0] * Math.sin(th), u[1] * Math.cos(th) + w[1] * Math.sin(th), u[2] * Math.cos(th) + w[2] * Math.sin(th)];
      let prev = sampleRAS(p), r75 = NaN;
      for (let s = step; s <= maxR; s += step) {
        const q = add(p, dir, s);
        if (!insideVolume(q)) break;
        const v = sampleRAS(q);
        if (v >= Tbone) break; // bone on this side: no measurement
        if (prev >= q75 && v < q75 && Number.isNaN(r75)) r75 = s - step + step * (prev - q75) / (prev - v);
        if (prev >= half && v < half && Number.isNaN(d[a])) d[a] = s - step + step * (prev - half) / (prev - v);
        if (prev >= q25 && v < q25) { if (!Number.isNaN(r75) && !Number.isNaN(d[a])) widths.push(s - step + step * (prev - q25) / (prev - v) - r75); break; }
        if (v > prev + 0.25 * (peak - B) && !Number.isNaN(d[a])) break; // climbing again: another structure
        prev = v;
      }
    }
    const ok = Array.from(d).filter((x) => !Number.isNaN(x));
    // diameters across (opposite rays): these hardly change when p is off-centre, so they tell a round lumen
    // from a merged or lop-sided one, and give the radius
    const chords: number[] = [];
    for (let a = 0; a < NR / 2; a++) if (!Number.isNaN(d[a]) && !Number.isNaN(d[a + NR / 2])) chords.push(d[a] + d[a + NR / 2]);
    const medC = median(chords), tol = opt("EXTRACT_ROUND", 1.25);
    const rhm = chords.length >= NR / 4 ? 0.5 * medC : ok.length >= NR / 2 ? median(ok) : NaN;
    const round = chords.length >= 0.6 * NR / 2 && Math.max(...chords) <= tol * medC && Math.min(...chords) >= medC / tol;
    const clean = round && chords.length >= NR / 2 - 1;
    const lopsided = chords.length >= 3 && !(Math.max(...chords) <= tol * medC && Math.min(...chords) >= medC / tol);
    // centre offset from opposite ray pairs (least squares over the directions that have both)
    let sxx = 0, sxy = 0, syy = 0, bx = 0, by = 0, pairs = 0;
    const lim = vox;
    for (let a = 0; a < NR / 2; a++) {
      const d1 = d[a], d2 = d[a + NR / 2];
      if (Number.isNaN(d1) || Number.isNaN(d2)) continue;
      const del = Math.max(-lim, Math.min(lim, 0.5 * (d1 - d2))), th = 2 * Math.PI * a / NR, c = Math.cos(th), s = Math.sin(th);
      sxx += c * c; sxy += c * s; syy += s * s; bx += c * del; by += s * del; pairs++;
    }
    let offset: Vec3 = [0, 0, 0];
    const det = sxx * syy - sxy * sxy;
    if (pairs >= 4 && det > 1e-6) { const ox = (syy * bx - sxy * by) / det, oy = (sxx * by - sxy * bx) / det; offset = add([u[0] * ox, u[1] * ox, u[2] * ox], w, oy); }
    return { rhm, offset, widths, clean, round, lopsided };
  };
  const tangentAt = (p: Vec3[], i: number, span: number): Vec3 => unit(sub(p[Math.min(p.length - 1, i + span)], p[Math.max(0, i - span)]));
  const arc = (p: Vec3[]) => { const s = [0]; for (let i = 1; i < p.length; i++) s.push(s[i - 1] + dist(p[i], p[i - 1])); return s; };

  interface Line { pts: Vec3[]; radii: number[]; parentPath: number; splitAt: number; fallbackR: number }
  const lines: Line[] = [];
  const allWidths: { w: number; r: number }[] = [];
  const span = Math.max(2, Math.round(1.5 * vox / ds));
  const smoothPasses = Math.round(opt("EXTRACT_SMOOTH", 1.3) ** 2 * vox * vox / (0.5 * ds * ds));
  const cleanAt = (p: Vec3[], i: number, rg: number): boolean => { const peak = sampleRAS(p[i]); return peak >= Tlow && probe(p[i], tangentAt(p, i, span), rg, peak).clean; };

  // a first estimate of the blur (edge width) from the longest path, needed to read the end caps
  let sigma0 = vox;
  {
    const p0 = smoothLine(resample(paths[0].vox.map(posOf), ds), smoothPasses), ws: { w: number; r: number }[] = [];
    const rg = Math.max(vox, median(paths[0].vox.map((r) => DT[r])));
    for (let i = Math.round(0.1 * p0.length); i < 0.9 * p0.length; i += 2) { const pr = probe(p0[i], tangentAt(p0, i, span), rg, sampleRAS(p0[i])); if (pr.round && pr.widths.length >= NR / 2) ws.push({ w: median(pr.widths), r: pr.rhm }); }
    if (ws.length >= 5) sigma0 = median(ws.map((x) => sigmaFrom(x.r, x.w)));
  }

  for (let pi = 0; pi < paths.length; pi++) {
    const path = paths[pi];
    let raw = path.vox.map(posOf);
    const dts = path.vox.map((r) => DT[r]);
    // distal end: the path runs into a corner of the end cap; cut back to where it is still centred
    let cutTip = raw.length - 1;
    { let d = 0; for (let i = raw.length - 1; i > 0; i--) { if (d >= 1.2 * dts[i]) { cutTip = i; break; } d += dist(raw[i], raw[i - 1]); cutTip = i - 1; } }
    let cutRoot = 0;
    if (pi === 0) { let d = 0; for (let i = 0; i < cutTip; i++) { if (d >= 1.2 * dts[i]) { cutRoot = i; break; } d += dist(raw[i], raw[i + 1]); cutRoot = i + 1; } }
    if (cutTip - cutRoot < 3) { cutRoot = 0; cutTip = raw.length - 1; }
    const rAnchorTip = dts[cutTip], rAnchorRoot = dts[cutRoot];
    raw = raw.slice(cutRoot, cutTip + 1);
    let splitAt = -1;
    if (pi > 0) {
      // join the parent's finished line at its closest point to the attachment voxel
      const par = lines[path.parentPath], a = posOf(path.attach);
      let best = Infinity;
      par.pts.forEach((q, i) => { const d2 = dist(q, a); if (d2 < best) { best = d2; splitAt = i; } });
      raw.unshift(par.pts[splitAt]);
    }
    let pts = smoothLine(resample(raw, ds), smoothPasses);
    const rgPath = Math.max(vox, median(dts));
    const dtAt = (i: number) => dts[Math.min(dts.length - 1, Math.max(0, Math.round(i * (dts.length - 1) / Math.max(1, pts.length - 1))))];

    // ---- the junction. Where lumens merge, the centre of the merged lumen is not the centreline of any of the
    // vessels, and the minimum-cost path cuts the corner. Take each limb where its cross-section is a clean
    // single lumen again, carry the three limbs straight on, and put the junction where they meet.
    let zoneLen = 0;
    if (pi > 0) {
      const par = lines[path.parentPath];
      const Rj = Math.max(vox, par.radii[splitAt] || DT[path.attach]);
      zoneLen = 1.3 * Rj;
      // Where a limb becomes a single round lumen again: the first sustained run of clean cross-sections that
      // follows a lop-sided one. (Right at a junction of nearly parallel vessels the merged lumen can look round.)
      // A limb that shows nothing lop-sided near the junction is clean from the start.
      const reachNear = Math.round((3 * Rj + 2 * vox) / ds), reachFar = Math.round((8 * Rj + 4 * vox) / ds), cleanRun = Math.ceil(2 * vox / ds);
      const firstClean = (p: Vec3[], from: number, dirn: number, rg: number, _fallback: number): number => {
        let seenBad = false, count = 0, i = from;
        for (let k = 0; k <= reachFar; k++) {
          i = from + dirn * k;
          if (i < 1 || i > p.length - 2) break;
          const peak = sampleRAS(p[i]);
          const bad = peak < Tlow || probe(p[i], tangentAt(p, i, span), rg, peak).lopsided;
          if (bad) { seenBad = true; count = 0; } else if (seenBad && ++count >= cleanRun) return i - dirn * (cleanRun - 1);
          if (!seenBad && k >= reachNear) break;
        }
        return seenBad ? Math.max(0, Math.min(p.length - 1, i)) : Math.max(0, Math.min(p.length - 1, from));
      };
      const fb = Math.round((1.3 * Rj + 0.5 * vox) / ds);
      const i1 = firstClean(pts, Math.round(0.5 * Rj / ds), +1, rgPath, fb);
      const nDir = (r: number, zone = 0) => Math.round(Math.max(3 * vox, 1.5 * r, 0.5 * zone) / ds);
      const i2 = Math.min(pts.length - 1, i1 + nDir(dtAt(i1), i1 * ds));
      let X: Vec3 | undefined, jd = splitAt, ju = splitAt, hasDown = false, hasUp = false, j0 = splitAt;
      const childLine = { P: pts[i1], d: unit(sub(pts[i1], pts[i2])) };
      // twice: the second time the parent's clean ends are looked for from the junction just found, since the
      // minimum-cost path usually joins the parent upstream of the true junction
      for (let round = 0; round < 2 && opt("EXTRACT_JUNCTION", 1) && i2 > i1 + 1; round++) {
        const d_ = firstClean(par.pts, j0 + 1, +1, Math.max(Rj, vox), fb), u_ = firstClean(par.pts, j0 - 1, -1, Math.max(Rj, vox), fb);
        const d2 = Math.min(par.pts.length - 1, d_ + nDir(Rj, (d_ - j0) * ds)), u2 = Math.max(0, u_ - nDir(Rj, (j0 - u_) * ds));
        const down_ = d2 > d_ + 1, up_ = u2 < u_ - 1;
        const linesIn = [childLine];
        if (down_) linesIn.push({ P: par.pts[d_], d: unit(sub(par.pts[d_], par.pts[d2])) });
        if (up_) linesIn.push({ P: par.pts[u_], d: unit(sub(par.pts[u_], par.pts[u2])) });
        if (linesIn.length < 2) break;
        // least squares: the point closest to all the lines
        const A = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 1]], b = [0, 0, 0];
        for (const { P, d } of linesIn) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) { const mrc = (r === c ? 1 : 0) - d[r] * d[c]; A[r][c] += mrc; b[r] += mrc * P[c]; }
        const det = A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) - A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) + A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
        if (!(det > 1e-3)) break;
        const Ai = invert4(A);
        const cand: Vec3 = [Ai[0][0] * b[0] + Ai[0][1] * b[1] + Ai[0][2] * b[2], Ai[1][0] * b[0] + Ai[1][1] * b[1] + Ai[1][2] * b[2], Ai[2][0] * b[0] + Ai[2][1] * b[1] + Ai[2][2] * b[2]];
        let near = Infinity, jn = j0;
        for (let j = Math.max(0, u_ - reachNear); j <= Math.min(par.pts.length - 1, d_ + reachNear); j++) { const dd = dist(cand, par.pts[j]); if (dd < near) { near = dd; jn = j; } }
        const ok = near <= 1.5 * Rj + vox && insideVolume(cand) && sampleRAS(cand) >= Tlow;
        if (DEBUG) console.log(`  path ${pi} junction (round ${round}): Rj ${(Rj / vox).toFixed(1)} vox, zone child ${(i1 * ds / vox).toFixed(1)} up ${((j0 - u_) * ds / vox).toFixed(1)} down ${((d_ - j0) * ds / vox).toFixed(1)} vox, ${linesIn.length} lines, off old line ${(near / vox).toFixed(2)} vox, moved ${((jn - j0) * ds / vox).toFixed(1)} vox ${ok ? "" : "(rejected)"}`);
        if (!ok) break;
        // a merge much longer than the vessel is wide cannot be carried straight: leave such a junction alone
        const zoneMax = opt("EXTRACT_ZONE_MAX", 5) * Rj + 2 * vox;
        if (i1 * ds > zoneMax || (d_ - j0) * ds > zoneMax || (j0 - u_) * ds > zoneMax) { X = undefined; break; }
        X = cand; jd = d_; ju = u_; hasDown = down_; hasUp = up_;
        if (jn === j0) break;
        j0 = jn;
      }
      if (X && !(ju <= j0 && j0 <= jd)) { ju = Math.min(ju, j0); jd = Math.max(jd, j0); }
      splitAt = X ? j0 : splitAt;
      if (X) {
        // rewrite the parent between its clean ends, through the junction
        const up = hasUp ? resample([par.pts[ju], X], ds) : [X], down = hasDown ? resample([X, par.pts[jd]], ds) : [X];
        const a0 = hasUp ? ju : splitAt, a1 = hasDown ? jd : splitAt;
        const newPts = par.pts.slice(0, a0).concat(up, down.slice(1), par.pts.slice(a1 + 1));
        const newR = par.radii.slice(0, a0).concat(up.map((_, i) => i === 0 && hasUp ? par.radii[a0] : NaN), down.slice(1).map((_, i, arr) => i === arr.length - 1 && hasDown ? par.radii[a1] : NaN), par.radii.slice(a1 + 1));
        const xi = a0 + up.length - 1, delta = newPts.length - par.pts.length;
        for (const l of lines) if (l.parentPath === path.parentPath) { if (l.splitAt >= a1) l.splitAt += delta; else if (l.splitAt > a0) l.splitAt = xi; }
        par.pts = newPts; par.radii = newR; splitAt = xi;
        pts = resample([X, pts[i1]], ds).concat(pts.slice(i1 + 1));
        zoneLen = dist(X, childLine.P);
      } else if (opt("EXTRACT_STRAIGHTEN", 1)) {
        // fallback: carry the branch straight back to where it comes closest to the parent's centreline
        const s = arc(pts), s1 = 1.3 * Rj + 0.5 * vox, s2 = s1 + Math.max(3 * vox, 1.5 * dtAt(Math.round(s1 / ds)));
        if (s[s.length - 1] >= s2 + vox) {
          const k1 = s.findIndex((x) => x >= s1), k2 = s.findIndex((x) => x >= s2), dir = unit(sub(pts[k1], pts[k2]));
          const win = Math.round(3 * Rj / ds) + 4;
          let best = Infinity, bestJ = -1;
          for (let t = 0; t <= 3 * Rj + 2 * vox; t += ds) {
            const q = add(pts[k1], dir, t);
            for (let j = Math.max(0, splitAt - win); j <= Math.min(par.pts.length - 1, splitAt + win); j++) { const d = dist(q, par.pts[j]); if (d < best) { best = d; bestJ = j; } }
          }
          if (bestJ >= 0 && best <= 0.75 * Rj + vox) { splitAt = bestJ; pts = resample([par.pts[bestJ], pts[k1]], ds).concat(pts.slice(k1 + 1)); zoneLen = dist(pts[0], pts[Math.min(pts.length - 1, k1)]); }
        }
      }
    }

    // ---- re-centre from the rays, with a light smoothing after each round
    for (let it = 0; it < opt("EXTRACT_RECENTRE", 2); it++) {
      const s = arc(pts), moved = pts.map((q) => q.slice() as Vec3);
      for (let i = 1; i < pts.length - 1; i++) {
        if (pi > 0 && s[i] < zoneLen) continue; // inside the junction
        const peak = sampleRAS(pts[i]);
        if (peak < Tlow) continue;
        const pr = probe(pts[i], tangentAt(pts, i, span), Math.max(vox, dtAt(i)), peak);
        if (pr.round) moved[i] = add(pts[i], pr.offset, 0.7);
      }
      pts = smoothLine(moved, Math.max(2, Math.round(smoothPasses / 3)));
    }

    // ---- distal extension, straight on from the centred part, to where the lumen ends
    const peakNear = (p: Vec3[], i0: number, i1: number) => median(p.slice(Math.max(0, i0), Math.min(p.length, i1 + 1)).map(sampleRAS));
    const back = Math.max(span, Math.round(Math.max(2 * rAnchorTip, 3 * vox) / ds));
    let tipHold = 1.5 * rAnchorTip;
    {
      const e = pts.length - 1, dir = unit(sub(pts[e], pts[Math.max(0, e - back)]));
      const peak = peakNear(pts, e - back, e), half = B + 0.5 * (peak - B);
      const maxExt = 2.5 * rAnchorTip + 4 * vox;
      let last = pts[e];
      for (let s = ds; s <= maxExt; s += ds) {
        const q = add(pts[e], dir, s);
        if (!insideVolume(q)) break;
        const v = sampleRAS(q);
        if (v < half || v >= Tbone) {
          const pv = sampleRAS(last); if (v < half && pv > half) last = add(last, dir, ds * (pv - half) / (pv - v));
          break;
        }
        last = q; pts.push(q);
      }
      if (last !== pts[pts.length - 1]) pts.push(last);
      // A rounded end narrows over its last radius and its centreline ends one radius short of the tip; a flat end
      // stays full to the tip, where the blur alone narrows it. Step back by what the narrowing shows.
      if (opt("EXTRACT_CAP", 1) && insideVolume(add(last, dir, 1.5 * vox))) {
        const rb: number[] = [];
        for (let i = Math.max(0, e - back); i <= e; i += 2) { const pr = probe(pts[i], dir, Math.max(vox, rAnchorTip), peak); if (!Number.isNaN(pr.rhm)) rb.push(pr.rhm); }
        const rFull = median(rb);
        if (rFull > 0) {
          const sA = arc(pts), E = sA[sA.length - 1];
          let s90 = sA[e];
          for (let i = e + 1; i < pts.length; i++) { const pr = probe(pts[i], dir, Math.max(vox, rAnchorTip), peak); if (!Number.isNaN(pr.rhm) && pr.rhm >= 0.9 * rFull) s90 = sA[i]; else break; }
          const depth = E - s90, flat = opt("EXTRACT_CAP_FLAT", 1.2) * sigma0, round = 0.564 * rFull + opt("EXTRACT_CAP_ROUND", 0.45) * sigma0;
          const backOff = round - flat > 0.3 * sigma0 ? rFull * Math.max(0, Math.min(1, (depth - flat) / (round - flat))) : 0.5 * rFull;
          if (DEBUG) console.log(`  path ${pi} tip: rFull ${(rFull / vox).toFixed(2)} vox, narrowing depth ${(depth / vox).toFixed(2)} vox (flat ${(flat / vox).toFixed(2)}, round ${(round / vox).toFixed(2)}), back off ${(backOff / vox).toFixed(2)} vox`);
          const target = E - backOff;
          while (pts.length > e + 1 && sA[pts.length - 1] > target) pts.pop();
          if (target > sA[pts.length - 1] + 1e-6) pts.push(add(pts[pts.length - 1], dir, target - sA[pts.length - 1]));
          tipHold = Math.max(tipHold, sA[pts.length - 1] - sA[e] + 0.5 * rAnchorTip);
        }
      }
    }
    if (pi === 0 && cutRoot > 0) {
      // proximal extension back to the seed's projection on the centred line
      const b = Math.min(pts.length - 1, Math.max(span, Math.round(Math.max(2 * rAnchorRoot, 3 * vox) / ds)));
      const dir = unit(sub(pts[0], pts[b]));
      const reach = Math.min(dot(sub(inp.seed, pts[0]), dir), 3 * rAnchorRoot + 4 * vox);
      const pre: Vec3[] = [];
      for (let s = ds; s < reach; s += ds) pre.push(add(pts[0], dir, s));
      if (reach > 0) pre.push(add(pts[0], dir, reach));
      pts = pre.reverse().concat(pts);
    }

    // ---- radii
    const s = arc(pts), total = s[s.length - 1];
    const radii = new Array<number>(pts.length).fill(NaN), loose = new Array<number>(pts.length).fill(NaN);
    const rootHold = pi === 0 ? 1.5 * rAnchorRoot : zoneLen;
    let nRound = 0, nAll = 0;
    for (let i = 0; i < pts.length; i++) {
      if (s[i] < rootHold || total - s[i] < tipHold) continue;
      const peak = median([-2, -1, 0, 1, 2].map((o) => sampleRAS(pts[Math.max(0, Math.min(pts.length - 1, i + o * 2))])));
      const pr = probe(pts[i], tangentAt(pts, i, span), Math.max(vox, 1.2 * dtAt(i)), peak);
      loose[i] = pr.rhm; nAll++;
      if (pr.round) { radii[i] = pr.rhm; nRound++; if (pr.widths.length >= NR / 2) allWidths.push({ w: median(pr.widths), r: pr.rhm }); }
    }
    lines.push({ pts, radii: nRound >= 0.3 * nAll && nRound >= 3 ? radii : loose, parentPath: path.parentPath, splitAt, fallbackR: Math.max(0.5 * vox, median(dts.slice(Math.floor(dts.length / 2))) - 0.5 * vox) });
  }
  // a child starts exactly on its parent
  for (const l of lines) if (l.parentPath >= 0) { l.splitAt = Math.max(0, Math.min(lines[l.parentPath].pts.length - 1, l.splitAt)); l.pts[0] = lines[l.parentPath].pts[l.splitAt]; }
  const splits: number[][] = lines.map(() => []);
  lines.forEach((l) => { if (l.parentPath >= 0) splits[l.parentPath].push(l.splitAt); });

  // ---- blur estimate from the edges of the thick vessels, then the radius correction
  const sigma = allWidths.length >= 5 ? median(allWidths.map((x) => sigmaFrom(x.r, x.w))) : sigma0;
  if (DEBUG) { const t = halfMaxTable(); console.log("  table r/hm/w/ratio:", [0, 3, 7, 12, 17, 27, 47, 77].map((i) => `${t.r[i].toFixed(1)}/${t.hm[i].toFixed(2)}/${t.w[i].toFixed(2)}/${(t.w[i] / t.hm[i]).toFixed(3)}`).join("  ")); }
  log(`blur sigma ${sigma.toFixed(3)} mm (${(sigma / vox).toFixed(2)} voxels) from ${allWidths.length} edge profiles`);
  lines.forEach((line, li) => {
    const r = line.radii.map((x) => Number.isNaN(x) ? NaN : (opt("EXTRACT_CORRECT", 1) ? trueRadius(x, sigma) : x));
    // running median over the measured points
    const win = Math.max(2, Math.round(2 * vox / ds));
    const med = r.map((x, i) => Number.isNaN(x) ? NaN : median(r.slice(Math.max(0, i - win), i + win + 1).filter((y) => !Number.isNaN(y))));
    // fill the gaps (ends, junctions, bone alongside): from the nearer side, but never across a junction
    const cutsHere = new Set(splits[li]);
    let i = 0;
    while (i < med.length) {
      if (!Number.isNaN(med[i])) { i++; continue; }
      let j = i; while (j < med.length && Number.isNaN(med[j])) j++;
      const left = i > 0 ? med[i - 1] : NaN, right = j < med.length ? med[j] : NaN;
      let mid = Math.floor((i + j) / 2);
      for (let k = i; k < j; k++) if (cutsHere.has(k)) { mid = k + 1; break; }
      for (let k = i; k < j; k++) med[k] = Number.isNaN(left) ? right : Number.isNaN(right) ? left : (k < mid ? left : right);
      i = j;
    }
    for (let k = 0; k < med.length; k++) if (!(med[k] > 0)) med[k] = line.fallbackR;
    line.radii = med;
  });

  // ---- split at junctions into branches
  const outSpacing = Math.min(0.5, ds);
  const branches: (Branch & { path: number })[] = [];
  const outlets: Vec3[] = [];
  lines.forEach((l, li) => {
    const last = l.pts.length - 1;
    const cuts = [...new Set([0, last, ...splits[li]])].sort((a, b) => a - b);
    for (let c = 0; c + 1 < cuts.length; c++) {
      let pts = l.pts.slice(cuts[c], cuts[c + 1] + 1), radii = l.radii.slice(cuts[c], cuts[c + 1] + 1);
      if (ds > 0.9 || outSpacing < ds) { // keep the spacing at most 1 mm
        const fine: Vec3[] = [], fr: number[] = [];
        for (let i = 0; i + 1 < pts.length; i++) {
          const k = Math.max(1, Math.ceil(dist(pts[i], pts[i + 1]) / 0.9));
          for (let q = 0; q < k; q++) { fine.push(add(pts[i], sub(pts[i + 1], pts[i]), q / k)); fr.push(radii[i] + (radii[i + 1] - radii[i]) * q / k); }
        }
        fine.push(pts[pts.length - 1]); fr.push(radii[radii.length - 1]);
        pts = fine; radii = fr;
      }
      branches.push({ points: pts, radii, path: li });
    }
    if (!splits[li].includes(last)) outlets.push(l.pts[last]);
  });
  log(`${branches.length} branches, ${outlets.length} outlets`);
  const out: Extracted = { branches, outlets, inlet: lines[0].pts[0], blurSigma: sigma, levels: { background: B, lumen: L, low: Tlow, bone: Tbone } };
  if (DEBUG) out.debug = { region: m };
  return out;
}

/** Reduce extracted centrelines to a tree of rigid tubes: one segment per branch. */
export function toTree(ex: Extracted) {
  const nodes: Vec3[] = [];
  const find = (p: Vec3, tol: number): number => { let best = -1, bd = tol; nodes.forEach((q, i) => { const d = dist(p, q); if (d <= bd) { bd = d; best = i; } }); return best; };
  const node = (p: Vec3): number => { let i = find(p, 1e-6); if (i < 0) { nodes.push([p[0], p[1], p[2]]); i = nodes.length - 1; } return i; };
  const segs: { a: number; b: number; radius: number; length: number }[] = [];
  const degree: number[] = [];
  for (const br of ex.branches) {
    const p = br.points, r = br.radii;
    if (!p || p.length < 2) continue;
    const a = node(p[0]), b = node(p[p.length - 1]);
    if (a === b) continue;
    let length = 0; const s = [0];
    for (let i = 1; i < p.length; i++) { length += dist(p[i], p[i - 1]); s.push(length); }
    // Poiseuille-equivalent radius: the length-weighted mean of r^-4, away from the junction zones where the
    // lumen across the centreline is that of the vessel being joined
    const mean = (from: number, to: number) => {
      let w = 0, acc = 0;
      for (let i = 0; i + 1 < p.length; i++) {
        const mid = 0.5 * (s[i] + s[i + 1]);
        if (mid < from || mid > to) continue;
        const dl = s[i + 1] - s[i], rr = 0.5 * (r[i] + r[i + 1]);
        if (!(rr > 0)) continue;
        w += dl; acc += dl / Math.pow(rr, 4);
      }
      return w > 0 ? Math.pow(acc / w, -0.25) : NaN;
    };
    const rmed = median(r.filter((x) => x > 0));
    let radius = mean(Math.min(1.5 * rmed, 0.25 * length), length - Math.min(1.5 * rmed, 0.25 * length));
    if (!(radius > 0)) radius = mean(0, length);
    if (!(radius > 0)) radius = rmed > 0 ? rmed : 1;
    segs.push({ a, b, radius, length });
    degree[a] = (degree[a] ?? 0) + 1; degree[b] = (degree[b] ?? 0) + 1;
  }
  const outlets: number[] = [];
  for (const o of ex.outlets ?? []) { const i = find(o, 1e-3); if (i >= 0 && !outlets.includes(i)) outlets.push(i); }
  let inlet = -1;
  if (ex.inlet) inlet = find(ex.inlet, 1e-3);
  if (inlet < 0) inlet = nodes.findIndex((_, i) => degree[i] === 1 && !outlets.includes(i));
  if (inlet < 0 && ex.branches.length) inlet = find(ex.branches[0].points[0], 1e-3);
  if (inlet < 0) inlet = 0;
  if (!outlets.length) nodes.forEach((_, i) => { if (degree[i] === 1 && i !== inlet) outlets.push(i); });
  // orient every segment away from the inlet
  const adj: number[][] = nodes.map(() => []);
  segs.forEach((s, i) => { adj[s.a].push(i); adj[s.b].push(i); });
  const seen = new Uint8Array(nodes.length), queue = [inlet]; seen[inlet] = 1;
  for (let h = 0; h < queue.length; h++) {
    const v = queue[h];
    for (const si of adj[v]) { const s = segs[si], o = s.a === v ? s.b : s.a; if (seen[o]) continue; seen[o] = 1; if (s.b === v) { s.b = s.a; s.a = v; } queue.push(o); }
  }
  return { nodes, segments: segs, inlet, outlets };
}
