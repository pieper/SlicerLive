// Vessel-tree extraction from a CT angiogram: smooth, band-threshold (bone excluded), opening,
// connected component from the seed, anisotropic EDT, centred geodesic distance from the seed,
// tips = local maxima, centrelines = back-traced paths, radii from the cross-section.

type V3 = [number, number, number];
interface Vol { raw: string; dtype: string; dims: number[]; ijkToRAS: number[][] }

function loadVolume(v: Vol): Float32Array {
  const b = Deno.readFileSync(v.raw);
  const n = v.dims[0] * v.dims[1] * v.dims[2];
  if (v.dtype === "uint8") return Float32Array.from(b.subarray(0, n));
  if (v.dtype === "int16") { const d = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + n * 2)); return Float32Array.from(d); }
  if (v.dtype === "uint16") { const d = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + n * 2)); return Float32Array.from(d); }
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + n * 4));
}

function inv4(m: number[][]): number[][] {
  const a = m.map((r, i) => [...r, ...[0, 1, 2, 3].map((j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < 4; c++) {
    let p = c; for (let r = c + 1; r < 4; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c]; for (let j = 0; j < 8; j++) a[c][j] /= d;
    for (let r = 0; r < 4; r++) if (r !== c) { const f = a[r][c]; for (let j = 0; j < 8; j++) a[r][j] -= f * a[c][j]; }
  }
  return a.map((r) => r.slice(4));
}
const apply = (m: number[][], p: number[]): V3 => [
  m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
  m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
  m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3]];

function gaussSmooth(a: Float32Array, dims: number[], sigma: number): Float32Array {
  const rad = Math.ceil(3 * sigma), ker: number[] = []; let ks = 0;
  for (let i = -rad; i <= rad; i++) { const v = Math.exp(-i * i / (2 * sigma * sigma)); ker.push(v); ks += v; }
  for (let i = 0; i < ker.length; i++) ker[i] /= ks;
  const [nx, ny, nz] = dims; const st = [1, nx, nx * ny];
  let src = a, dst = new Float32Array(a.length);
  for (let ax = 0; ax < 3; ax++) {
    const n = dims[ax], s = st[ax];
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = [i, j, k][ax]; const base = i + nx * (j + ny * k) - c * s;
      let acc = 0;
      for (let t = -rad; t <= rad; t++) { let cc = c + t; if (cc < 0) cc = 0; else if (cc >= n) cc = n - 1; acc += ker[t + rad] * src[base + cc * s]; }
      dst[i + nx * (j + ny * k)] = acc;
    }
    const t = src; src = dst; dst = (ax === 0 ? new Float32Array(a.length) : t);
  }
  return src;
}

/** Squared anisotropic EDT (mm^2) to the nearest zero voxel. */
function edt(mask: Uint8Array, dims: number[], sp: number[]): Float32Array {
  const [nx, ny, nz] = dims; const INF = 1e20;
  const f = new Float32Array(mask.length); for (let i = 0; i < f.length; i++) f[i] = mask[i] ? INF : 0;
  const st = [1, nx, nx * ny];
  const maxn = Math.max(nx, ny, nz);
  const v = new Int32Array(maxn), z = new Float64Array(maxn + 1), d = new Float64Array(maxn), g = new Float64Array(maxn);
  for (let ax = 0; ax < 3; ax++) {
    const n = dims[ax], s = st[ax], w = sp[ax];
    const o1 = (ax + 1) % 3, o2 = (ax + 2) % 3;
    for (let b = 0; b < dims[o2]; b++) for (let a = 0; a < dims[o1]; a++) {
      const base = a * st[o1] + b * st[o2];
      for (let i = 0; i < n; i++) g[i] = f[base + i * s];
      let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
      for (let q = 1; q < n; q++) {
        let sx: number;
        while (true) {
          const p = v[k];
          sx = ((g[q] + (q * w) ** 2) - (g[p] + (p * w) ** 2)) / (2 * w * (q - p));
          if (sx <= z[k] && k > 0) k--; else break;
        }
        if (sx <= z[k]) { v[k] = q; z[k] = -INF; z[k + 1] = INF; } else { k++; v[k] = q; z[k] = sx; z[k + 1] = INF; }
      }
      k = 0;
      for (let q = 0; q < n; q++) { while (z[k + 1] < q * w) k++; d[q] = (q - v[k]) ** 2 * w * w + g[v[k]]; }
      for (let i = 0; i < n; i++) f[base + i * s] = d[i];
    }
  }
  return f;
}

class Heap {
  k: Float64Array; v: Int32Array; n = 0;
  constructor(cap: number) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); }
  push(key: number, val: number) {
    if (this.n >= this.k.length) { const k2 = new Float64Array(this.k.length * 2); k2.set(this.k); this.k = k2; const v2 = new Int32Array(this.v.length * 2); v2.set(this.v); this.v = v2; }
    let i = this.n++; const k = this.k, v = this.v;
    while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  }
  pop(): number { // returns val; key in this.topKey
    const k = this.k, v = this.v; const rv = v[0]; this.topKey = k[0]; this.n--;
    if (this.n > 0) {
      const key = k[this.n], val = v[this.n]; let i = 0;
      while (true) { let c = 2 * i + 1; if (c >= this.n) break; if (c + 1 < this.n && k[c + 1] < k[c]) c++; if (k[c] >= key) break; k[i] = k[c]; v[i] = v[c]; i = c; }
      k[i] = key; v[i] = val;
    }
    return rv;
  }
  topKey = 0;
}

const EXTEND_TIPS = false; // tips end where the lumen EDT falls to ~55% of its local maximum (between flat and round caps)
const NB: number[][] = []; for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy || dz) NB.push([dx, dy, dz]);

export interface Branch { points: V3[]; radii: number[]; parent?: number; attach?: number; inlet?: boolean }

export function extract(inp: any) {
  const vol: Vol = inp.volume;
  const dims = vol.dims, [nx, ny, nz] = dims, M = vol.ijkToRAS;
  const sp = [0, 1, 2].map((c) => Math.hypot(M[0][c], M[1][c], M[2][c]));
  const spMin = Math.min(...sp), spMean = (sp[0] + sp[1] + sp[2]) / 3;
  const raw = loadVolume(vol);
  const S = gaussSmooth(raw, dims, 0.8);
  const Minv = inv4(M);
  const seedIjk = apply(Minv, inp.seed);
  const si = Math.min(nx - 1, Math.max(0, Math.round(seedIjk[0]))), sj = Math.min(ny - 1, Math.max(0, Math.round(seedIjk[1]))), sk = Math.min(nz - 1, Math.max(0, Math.round(seedIjk[2])));
  const lin = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  // lumen level at the seed, background level
  let L = 0, cnt = 0;
  for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
    const i = si + di, j = sj + dj, k = sk + dk; if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue; L += S[lin(i, j, k)]; cnt++;
  }
  L /= cnt;
  const hist: number[] = []; const stride = Math.max(1, Math.floor(S.length / 200000));
  for (let i = 0; i < S.length; i += stride) if (S[i] > -150 && S[i] < 150) hist.push(S[i]);
  hist.sort((a, b) => a - b);
  const bg = hist.length ? hist[hist.length >> 1] : 40;
  const mid = (L + bg) / 2;
  const boneT = Math.max(520, L + 150);
  console.log(`extract: dims ${dims} sp ${sp.map((x) => x.toFixed(2))} L=${L.toFixed(0)} bg=${bg.toFixed(0)} mid=${mid.toFixed(0)} boneT=${boneT.toFixed(0)}`);

  // loose lumen mask: above ~40% of the way from background to lumen, not bone, not in the partial-volume
  // shell around bone (bone core = smoothed HU above boneT)
  const tLo = bg + 0.4 * (L - bg);
  const boneFree = new Uint8Array(S.length); let anyBone = false;
  for (let i = 0; i < S.length; i++) { if (S[i] >= boneT) anyBone = true; boneFree[i] = S[i] >= boneT ? 0 : 1; }
  const open = new Uint8Array(S.length), er = open, cand = open; let boneDist: Float32Array | null = null;
  if (anyBone) {
    const bd = edt(boneFree, dims, sp); boneDist = bd;
    const lim = (2.6 * spMin) ** 2;
    for (let i = 0; i < S.length; i++) open[i] = S[i] > tLo && bd[i] > lim ? 1 : 0;
  } else for (let i = 0; i < S.length; i++) open[i] = S[i] > tLo ? 1 : 0;
  // snap seed to nearest opened voxel
  let seedC = -1;
  { let best = 1e18; const R = 6;
    for (let dk = -R; dk <= R; dk++) for (let dj = -R; dj <= R; dj++) for (let di = -R; di <= R; di++) {
      const i = si + di, j = sj + dj, k = sk + dk; if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue;
      const c = lin(i, j, k); if (!er[c]) continue;
      const d = (di * sp[0]) ** 2 + (dj * sp[1]) ** 2 + (dk * sp[2]) ** 2; if (d < best) { best = d; seedC = c; }
    }
    if (seedC < 0) { for (let dk = -R; dk <= R; dk++) for (let dj = -R; dj <= R; dj++) for (let di = -R; di <= R; di++) {
      const i = si + di, j = sj + dj, k = sk + dk; if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue;
      const c = lin(i, j, k); if (!open[c]) continue;
      const d = (di * sp[0]) ** 2 + (dj * sp[1]) ** 2 + (dk * sp[2]) ** 2; if (d < best) { best = d; seedC = c; } } }
  }
  if (seedC < 0) return { branches: [], outlets: [] };
  // component (6-connected) from seed
  const comp = new Uint8Array(S.length);
  { const q = new Int32Array(S.length); let h = 0, t = 0; q[t++] = seedC; comp[seedC] = 1;
    while (h < t) { const c = q[h++]; const i = c % nx, j = ((c / nx) | 0) % ny, k = (c / (nx * ny)) | 0;
      if (i > 0 && open[c - 1] && !comp[c - 1]) { comp[c - 1] = 1; q[t++] = c - 1; }
      if (i < nx - 1 && open[c + 1] && !comp[c + 1]) { comp[c + 1] = 1; q[t++] = c + 1; }
      if (j > 0 && open[c - nx] && !comp[c - nx]) { comp[c - nx] = 1; q[t++] = c - nx; }
      if (j < ny - 1 && open[c + nx] && !comp[c + nx]) { comp[c + nx] = 1; q[t++] = c + nx; }
      if (k > 0 && open[c - nx * ny] && !comp[c - nx * ny]) { comp[c - nx * ny] = 1; q[t++] = c - nx * ny; }
      if (k < nz - 1 && open[c + nx * ny] && !comp[c + nx * ny]) { comp[c + nx * ny] = 1; q[t++] = c + nx * ny; }
    }
    console.log(`component voxels ${t}`);
  }
  if (Deno.env.get('BF_DEBUG')) { Deno.writeFileSync(Deno.env.get('BF_DEBUG')! + '.comp', comp); Deno.writeFileSync(Deno.env.get('BF_DEBUG')! + '.cand', cand); Deno.writeFileSync(Deno.env.get('BF_DEBUG')! + '.open', open); }
  // crop with padding (replicating the volume border so vessels leaving the volume are not capped)
  let lo = [1e9, 1e9, 1e9], hi = [-1, -1, -1];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (comp[lin(i, j, k)]) {
    if (i < lo[0]) lo[0] = i; if (j < lo[1]) lo[1] = j; if (k < lo[2]) lo[2] = k;
    if (i > hi[0]) hi[0] = i; if (j > hi[1]) hi[1] = j; if (k > hi[2]) hi[2] = k;
  }
  const PAD = 3;
  const o = lo.map((l) => l - PAD); // crop origin in volume index space
  const cd = [0, 1, 2].map((a) => hi[a] - lo[a] + 1 + 2 * PAD);
  const [cx, cy, cz] = cd; const cs = [1, cx, cx * cy];
  const cm = new Uint8Array(cx * cy * cz);
  for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
    let gi = i + o[0], gj = j + o[1], gk = k + o[2];
    const inside = gi >= 0 && gj >= 0 && gk >= 0 && gi < nx && gj < ny && gk < nz;
    if (!inside) { gi = Math.min(nx - 1, Math.max(0, gi)); gj = Math.min(ny - 1, Math.max(0, gj)); gk = Math.min(nz - 1, Math.max(0, gk)); }
    cm[i + cx * (j + cy * k)] = comp[lin(gi, gj, gk)];
  }
  const d2 = edt(cm, cd, sp);
  const ed = new Float32Array(d2.length); let rmax = 0;
  for (let i = 0; i < ed.length; i++) { ed[i] = Math.sqrt(d2[i]); if (ed[i] > rmax) rmax = ed[i]; }
  const nc = cm.length;
  const seedL = (seedC % nx - o[0]) + cx * ((((seedC / nx) | 0) % ny - o[1]) + cy * (((seedC / (nx * ny)) | 0) - o[2]));
  const wgt = new Float32Array(nc);
  for (let i = 0; i < nc; i++) wgt[i] = cm[i] ? Math.pow(rmax / Math.max(ed[i], 0.5 * spMin), 2) : 0;
  // geodesic distance
  const D = new Float64Array(nc).fill(Infinity); const par = new Int32Array(nc).fill(-1);
  const nbStep = NB.map(([dx, dy, dz]) => ({ off: dx * cs[0] + dy * cs[1] + dz * cs[2], len: Math.hypot(dx * sp[0], dy * sp[1], dz * sp[2]), dx, dy, dz }));
  { const hp = new Heap(1 << 20); D[seedL] = 0; hp.push(0, seedL);
    while (hp.n > 0) {
      const c = hp.pop(); const dc = hp.topKey; if (dc > D[c]) continue;
      const i = c % cx, j = ((c / cx) | 0) % cy, k = (c / (cx * cy)) | 0;
      for (const nb of nbStep) {
        const ii = i + nb.dx, jj = j + nb.dy, kk = k + nb.dz;
        if (ii < 0 || jj < 0 || kk < 0 || ii >= cx || jj >= cy || kk >= cz) continue;
        const n2 = c + nb.off; if (!cm[n2]) continue;
        const nd = dc + nb.len * 0.5 * (wgt[c] + wgt[n2]);
        if (nd < D[n2]) { D[n2] = nd; par[n2] = c; hp.push(nd, n2); }
      }
    }
  }
  // tips: local maxima of D
  const tips: number[] = [];
  for (let k = 1; k < cz - 1; k++) for (let j = 1; j < cy - 1; j++) for (let i = 1; i < cx - 1; i++) {
    const c = i + cx * (j + cy * k); if (!cm[c] || D[c] === Infinity) continue;
    let ismax = true; const dc = D[c];
    for (const nb of nbStep) { const n2 = c + nb.off; if (cm[n2] && (D[n2] > dc || (D[n2] === dc && n2 > c))) { ismax = false; break; } }
    if (ismax) tips.push(c);
  }
  tips.sort((a, b) => D[b] - D[a]);
  console.log(`tips ${tips.length}, rmax ${rmax.toFixed(2)}`);
  const toRAS = (c: number): V3 => apply(M, [c % cx + o[0], ((c / cx) | 0) % cy + o[1], ((c / (cx * cy)) | 0) + o[2]]);
  const onPath = new Uint8Array(nc), covered = new Uint8Array(nc);
  const stamp = (c: number, rfloor: number) => {
    const i = c % cx, j = ((c / cx) | 0) % cy, k = (c / (cx * cy)) | 0; const r = 1.3 * Math.max(ed[c], rfloor) + spMin;
    const ri = Math.ceil(r / sp[0]), rj = Math.ceil(r / sp[1]), rk = Math.ceil(r / sp[2]);
    for (let dk = -rk; dk <= rk; dk++) for (let dj = -rj; dj <= rj; dj++) for (let di = -ri; di <= ri; di++) {
      const ii = i + di, jj = j + dj, kk = k + dk; if (ii < 0 || jj < 0 || kk < 0 || ii >= cx || jj >= cy || kk >= cz) continue;
      if ((di * sp[0]) ** 2 + (dj * sp[1]) ** 2 + (dk * sp[2]) ** 2 <= r * r) covered[ii + cx * (jj + cy * kk)] = 1;
    }
  };
  let inletFound = false; const pathAll: number[] = [];
  interface RawBr { vox: number[]; attachVox: number; tip: number }
  const raws: RawBr[] = []; const inletRaw = new Set<RawBr>();
  for (const t of tips) {
    if (covered[t]) { if (Deno.env.get('BF_DEBUG')) console.log('covered tip', toRAS(t).map((x) => x.toFixed(1)).join(','), 'D', D[t].toFixed(0)); continue; }
    const path: number[] = []; let c = t;
    while (c >= 0 && !onPath[c]) { path.push(c); c = par[c]; }
    const attach = c; // -1 for the very first path (ends at the seed)
    path.reverse(); // from junction toward tip
    let len = 0, maxE = 0;
    for (let q = 1; q < path.length; q++) {
      const a = path[q - 1], b = path[q];
      const ai = a % cx, aj = ((a / cx) | 0) % cy, ak = (a / (cx * cy)) | 0, bi = b % cx, bj = ((b / cx) | 0) % cy, bk = (b / (cx * cy)) | 0;
      len += Math.hypot((ai - bi) * sp[0], (aj - bj) * sp[1], (ak - bk) * sp[2]);
    }
    for (const p of path) maxE = Math.max(maxE, ed[p]);
    let tl0 = Math.min(path.length, 8), tipR = 0;
    for (let it = 0; it < 2; it++) { tipR = 0; for (let q = path.length - tl0; q < path.length; q++) tipR = Math.max(tipR, ed[path[q]]); tl0 = Math.min(path.length, Math.ceil(1.6 * tipR / spMin) + 2); }
    const leff = len - (attach >= 0 ? ed[attach] : 0);
    if (Deno.env.get('BF_DEBUG')) console.log('tip', toRAS(t).map((x) => x.toFixed(1)).join(','), 'D', D[t].toFixed(0), 'len', len.toFixed(1), 'maxE', maxE.toFixed(2), 'attach', attach);
    const seedLoc = seedL; const sI = seedLoc % cx, sJ = ((seedLoc / cx) | 0) % cy, sK = (seedLoc / (cx * cy)) | 0;
    const aI = attach % cx, aJ = ((attach / cx) | 0) % cy, aK = (attach / (cx * cy)) | 0;
    const nearSeed = attach >= 0 && Math.hypot((aI - sI) * sp[0], (aJ - sJ) * sp[1], (aK - sK) * sp[2]) <= 1.5 * ed[seedLoc] + 2 * spMin;
    const isInlet = !inletFound && nearSeed && len >= 1.2 * ed[seedLoc] && len >= 3 * spMin;
    let protr = -1e9;
    if (raws.length > 0) { // protrusion of the tip beyond the lumen of the nearest already-traced path voxel
      const ti = t % cx, tj = ((t / cx) | 0) % cy, tk = (t / (cx * cy)) | 0; let best = 1e18, bp = -1;
      for (const p of pathAll) { const d = ((p % cx) - ti) ** 2 * sp[0] * sp[0] + (((p / cx) | 0) % cy - tj) ** 2 * sp[1] * sp[1] + ((p / (cx * cy) | 0) - tk) ** 2 * sp[2] * sp[2]; if (d < best) { best = d; bp = p; } }
      protr = Math.sqrt(best) - ed[bp];
    }
    const longEnough = leff >= Math.max(3 * spMean, 2.5 * tipR) || protr >= Math.max(2 * spMean, tipR + 0.5 * spMin);
    if (raws.length > 0 && !isInlet && !longEnough) continue;
    if (isInlet) inletFound = true;
    { let tl = Math.min(path.length, 8); let refE = 0; for (let it = 0; it < 2; it++) { refE = 0; for (let q = path.length - tl; q < path.length; q++) refE = Math.max(refE, ed[path[q]]); tl = Math.min(path.length, Math.ceil(1.6 * refE / spMin) + 2); }
      path.forEach((p, q) => { onPath[p] = 1; pathAll.push(p); stamp(p, q >= path.length - tl ? refE : 0); }); }
    { const rbn = { vox: attach >= 0 ? [attach, ...path] : path, attachVox: attach, tip: t }; raws.push(rbn); if (isInlet) inletRaw.add(rbn); }
  }
  console.log(`raw branches ${raws.length}`);
  const isInletCandidate = (rb: RawBr) => rb.attachVox >= 0 && inletRaw.has(rb);
  // voxel -> RAS
  // convert each raw branch to a smoothed, trimmed, resampled polyline
  const STEP = Math.min(0.5, 0.75 * spMin);
  const branches: Branch[] = [];
  const owner = new Int32Array(nc).fill(-1); // voxel -> branch index (first owner)
  const allPts: { br: number; idx: number; p: V3 }[] = [];
  raws.forEach((rb, bi) => {
    let vox = rb.vox;
    // trim the tail near the wall
    const edv = vox.map((c) => ed[c]);
    const n0 = vox.length;
    let tailN = Math.min(n0, 8), ref = 0;
    for (let it = 0; it < 2; it++) { ref = 0; for (let q = n0 - tailN; q < n0; q++) ref = Math.max(ref, edv[q]); tailN = Math.min(n0, Math.ceil(1.6 * ref / spMin) + 2); }
    let end = n0;
    while (end > 3 && edv[end - 1] < 0.55 * ref) end--;
    vox = vox.slice(0, end);
    let pts = vox.map(toRAS);
    const rad = vox.map((c) => ed[c]);
    // smooth (moving average keeping ends)
    const W = 3; const sm: V3[] = pts.map((p) => [...p] as V3), sr = rad.slice();
    for (let q = 0; q < pts.length; q++) {
      const w = Math.min(W, q, pts.length - 1 - q); if (w <= 0) continue;
      let a = [0, 0, 0], r = 0; for (let t = -w; t <= w; t++) { for (let d = 0; d < 3; d++) a[d] += pts[q + t][d]; r += rad[q + t]; }
      sm[q] = [a[0] / (2 * w + 1), a[1] / (2 * w + 1), a[2] / (2 * w + 1)]; sr[q] = r / (2 * w + 1);
    }
    // resample
    const cum = [0]; for (let q = 1; q < sm.length; q++) cum.push(cum[q - 1] + Math.hypot(sm[q][0] - sm[q - 1][0], sm[q][1] - sm[q - 1][1], sm[q][2] - sm[q - 1][2]));
    const total = cum[cum.length - 1];
    const ns = Math.max(1, Math.ceil(total / STEP));
    const P: V3[] = [], R: number[] = []; let seg = 0;
    for (let s = 0; s <= ns; s++) {
      const t = (s / ns) * total; while (seg < cum.length - 2 && cum[seg + 1] < t) seg++;
      const f = cum[seg + 1] > cum[seg] ? (t - cum[seg]) / (cum[seg + 1] - cum[seg]) : 0;
      P.push([0, 1, 2].map((d) => sm[seg][d] * (1 - f) + sm[seg + 1 === sm.length ? seg : seg + 1][d] * f) as V3);
      R.push(sr[seg] * (1 - f) + sr[Math.min(seg + 1, sm.length - 1)] * f);
    }
    let parent: number | undefined, attach: number | undefined;
    if (rb.attachVox >= 0) {
      // nearest point among earlier branches
      const a = toRAS(rb.attachVox); let best = 1e18, bb = -1, bidx = -1;
      for (const q of allPts) { const d = (q.p[0] - a[0]) ** 2 + (q.p[1] - a[1]) ** 2 + (q.p[2] - a[2]) ** 2; if (d < best) { best = d; bb = q.br; bidx = q.idx; } }
      parent = bb; attach = bidx;
      P[0] = [...branches[bb].points[bidx]] as V3;
      if (!isInletCandidate(rb)) { const rep = repairJunction(P, R, branches[bb].points, bidx, STEP); if (rep >= 0) attach = rep; }
      P[0] = [...branches[bb].points[attach]] as V3;
    }
    P.forEach((p, idx) => allPts.push({ br: bi, idx, p }));
    branches.push({ points: P, radii: R, parent, attach, inlet: inletRaw.has(rb) ? true : undefined });
  });
  { // extend each branch end along its direction to where the lumen intensity falls to half
    const sampS = (p: V3): number => { const g = apply(Minv, p); const i0 = Math.floor(g[0]), j0 = Math.floor(g[1]), k0 = Math.floor(g[2]);
      if (i0 < 0 || j0 < 0 || k0 < 0 || i0 + 1 >= nx || j0 + 1 >= ny || k0 + 1 >= nz) return NaN;
      const fx = g[0] - i0, fy = g[1] - j0, fz = g[2] - k0; let v = 0;
      for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) v += (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz) * S[(i0 + dx) + nx * ((j0 + dy) + ny * (k0 + dz))];
      return v; };
    for (const b of branches) {
      const n = b.points.length; if (n < 6) continue;
      const e = b.points[n - 1], a = b.points[n - 5]; let d: V3 = [e[0] - a[0], e[1] - a[1], e[2] - a[2]]; const dn = Math.hypot(...d); if (dn === 0) continue; d = [d[0] / dn, d[1] / dn, d[2] / dn];
      let lc = 0; for (let q = n - 4; q < n; q++) lc += sampS(b.points[q]); lc /= 4;
      const thr = bg + 0.5 * (lc - bg); const rEnd = b.radii[n - 1]; const maxExt = 3 * rEnd + 3;
      let best = 0; const stp = 0.25 * spMin;
      for (let t = stp; t <= maxExt; t += stp) { const v = sampS([e[0] + d[0] * t, e[1] + d[1] * t, e[2] + d[2] * t]); if (Number.isNaN(v) || v < thr) break; best = t; }
      if (EXTEND_TIPS && best > 0.4) { const ns = Math.ceil(best / STEP); for (let q = 1; q <= ns; q++) { const t = best * q / ns; b.points.push([e[0] + d[0] * t, e[1] + d[1] * t, e[2] + d[2] * t]); b.radii.push(rEnd); } }
    }
  }
  { // lumen neighbourhood: within ~2.5 voxels of the loose mask, but clear of the bone shell
    const near = new Uint8Array(S.length);
    const dOut = edt(open.map((v) => 1 - v) as Uint8Array, dims, sp); // distance to the nearest loose-mask voxel
    const lim2 = (2.5 * spMin) ** 2;
    for (let i = 0; i < S.length; i++) near[i] = open[i] || (dOut[i] <= lim2 && (!boneDist || boneDist[i] > (1.6 * spMin) ** 2)) ? 1 : 0;
    // blur (PSF sigma, mm) from the gradient across half-maximum voxels of the smoothed volume
    const gs: number[] = [];
    for (let k = 1; k < nz - 1; k += 1) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const c = lin(i, j, k); const v = S[c]; if (!open[c] || v < bg + 0.35 * (L - bg) || v > bg + 0.65 * (L - bg)) continue;
      const gx = (S[c + 1] - S[c - 1]) / (2 * sp[0]), gy = (S[c + nx] - S[c - nx]) / (2 * sp[1]), gz = (S[c + nx * ny] - S[c - nx * ny]) / (2 * sp[2]);
      gs.push(Math.hypot(gx, gy, gz));
    }
    gs.sort((a, b) => a - b); const gmed = gs.length ? gs[Math.floor(gs.length * 0.8)] : 0;
    const sigS = gmed > 0 ? (L - bg) / (Math.sqrt(2 * Math.PI) * gmed) : 0.8 * spMean;
    const sigPsf = Math.sqrt(Math.max(sigS * sigS - (0.8 * spMean) ** 2, (0.25 * spMean) ** 2));
    console.log(`psf sigma ~ ${sigPsf.toFixed(2)} mm (edge ${sigS.toFixed(2)})`);
    refineRadii(branches, raw, dims, Minv, bg, L, near, sp, sigPsf); }
  const inletBr = branches.findIndex((b) => b.inlet);
  const outlets: V3[] = []; branches.forEach((b, i) => { if (!b.inlet) outlets.push(b.points[b.points.length - 1]); });
  // when no inlet branch exists the inlet is the start of branch 0
  return { branches, outlets, inlet: inletBr >= 0 ? branches[inletBr].points[branches[inletBr].points.length - 1] : branches[0]?.points[0], seed: inp.seed };
}

/** Straighten the start of a child branch: fit a line to its first well-separated stretch and extend it back to the parent's centreline. Returns the new attach index on the parent or -1. */
function repairJunction(P: V3[], R: number[], par: V3[], attach: number, STEP: number): number {
  const n = P.length; if (n < 8) return -1;
  const cum = [0]; for (let q = 1; q < n; q++) cum.push(cum[q - 1] + Math.hypot(P[q][0] - P[q - 1][0], P[q][1] - P[q - 1][1], P[q][2] - P[q - 1][2]));
  const total = cum[n - 1]; const rC = R[Math.min(n - 1, Math.floor(n * 0.6))];
  const s1 = 2.0 * rC + 1.0, s2 = s1 + Math.max(5, 4 * rC);
  if (total < s1 + 3) return -1;
  const idx: number[] = []; for (let q = 0; q < n; q++) if (cum[q] >= s1 && cum[q] <= Math.min(s2, total)) idx.push(q);
  if (idx.length < 4) return -1;
  const m: V3 = [0, 0, 0]; for (const q of idx) for (let d = 0; d < 3; d++) m[d] += P[q][d] / idx.length;
  // principal direction by power iteration on the covariance
  const cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; for (const q of idx) { const v = [0, 1, 2].map((d) => P[q][d] - m[d]); for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) cov[a][b] += v[a] * v[b]; }
  let dir = [P[idx[idx.length - 1]][0] - P[idx[0]][0], P[idx[idx.length - 1]][1] - P[idx[0]][1], P[idx[idx.length - 1]][2] - P[idx[0]][2]];
  for (let it = 0; it < 30; it++) { const nd = [0, 1, 2].map((a) => cov[a][0] * dir[0] + cov[a][1] * dir[1] + cov[a][2] * dir[2]); const nn = Math.hypot(nd[0], nd[1], nd[2]) || 1; dir = nd.map((x) => x / nn); }
  const w0 = P[idx[0]]; // window start; direction pointing away from the parent
  if ((P[idx[idx.length - 1]][0] - w0[0]) * dir[0] + (P[idx[idx.length - 1]][1] - w0[1]) * dir[1] + (P[idx[idx.length - 1]][2] - w0[2]) * dir[2] < 0) dir = dir.map((x) => -x);
  // closest approach of the back-extended ray to the parent's polyline
  let best = 1e18, bq = -1;
  for (let q = 0; q < par.length; q++) {
    const v = [par[q][0] - m[0], par[q][1] - m[1], par[q][2] - m[2]]; const t = v[0] * dir[0] + v[1] * dir[1] + v[2] * dir[2];
    const tw = (w0[0] - m[0]) * dir[0] + (w0[1] - m[1]) * dir[1] + (w0[2] - m[2]) * dir[2];
    if (t > tw) continue; // must lie behind the window start
    const perp = Math.hypot(v[0] - t * dir[0], v[1] - t * dir[1], v[2] - t * dir[2]);
    const dw = Math.hypot(par[q][0] - w0[0], par[q][1] - w0[1], par[q][2] - w0[2]);
    if (dw > 3 * s1 + 12) continue;
    if (perp < best) { best = perp; bq = q; }
  }
  const rp = R[0]; if (bq < 0 || best > Math.max(1.0, 0.8 * rp)) return -1;
  const q0 = par[bq]; const startIdx = idx[0];
  const seg = Math.hypot(w0[0] - q0[0], w0[1] - q0[1], w0[2] - q0[2]); const ns = Math.max(1, Math.ceil(seg / STEP));
  const nP: V3[] = [], nR: number[] = [];
  for (let k = 0; k < ns; k++) { const f = k / ns; nP.push([q0[0] + (w0[0] - q0[0]) * f, q0[1] + (w0[1] - q0[1]) * f, q0[2] + (w0[2] - q0[2]) * f]); nR.push(R[startIdx]); }
  const tailP = P.slice(startIdx), tailR = R.slice(startIdx);
  P.length = 0; R.length = 0; P.push(...nP, ...tailP); R.push(...nR, ...tailR);
  return bq;
}

/** Radius from the integrated (soft) area of the lumen in the plane perpendicular to the centreline. */
function refineRadii(branches: Branch[], raw: Float32Array, dims: number[], Minv: number[][], bg: number, Lglob: number, near: Uint8Array, sp: number[], sigPsf: number) {
  const [nx, ny, nz] = dims; const spMin = Math.min(...sp);
  const sample = (p: V3): number => {
    const g = apply(Minv, p); const i0 = Math.floor(g[0]), j0 = Math.floor(g[1]), k0 = Math.floor(g[2]);
    if (i0 < 0 || j0 < 0 || k0 < 0 || i0 + 1 >= nx || j0 + 1 >= ny || k0 + 1 >= nz) return NaN;
    const fx = g[0] - i0, fy = g[1] - j0, fz = g[2] - k0; let v = 0;
    for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++)
      v += (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz) * raw[(i0 + dx) + nx * ((j0 + dy) + ny * (k0 + dz))];
    return v;
  };
  // label each lumen-neighbourhood voxel with the branch of its nearest centreline point (BFS Voronoi)
  const label = new Int16Array(near.length).fill(-1);
  { const q: number[] = []; let hd = 0;
    branches.forEach((b, bi) => b.points.forEach((p) => { const g = apply(Minv, p); const i = Math.round(g[0]), j = Math.round(g[1]), k = Math.round(g[2]);
      if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return; const c = i + nx * (j + ny * k); if (label[c] < 0) { label[c] = bi; q.push(c); } }));
    while (hd < q.length) { const c = q[hd++]; const i = c % nx, j = ((c / nx) | 0) % ny, k = (c / (nx * ny)) | 0;
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const ii = i + dx, jj = j + dy, kk = k + dz; if (ii < 0 || jj < 0 || kk < 0 || ii >= nx || jj >= ny || kk >= nz) continue;
        const c2 = ii + nx * (jj + ny * kk); if (near[c2] && label[c2] < 0) { label[c2] = label[c]; q.push(c2); } } } }
  const labelAt = (p: V3): number => {
    const g = apply(Minv, p); const i = Math.round(g[0]), j = Math.round(g[1]), k = Math.round(g[2]);
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return -1; return label[i + nx * (j + ny * k)];
  };
  const h = 0.4 * spMin;
  const info = branches.map((b) => {
    const n = b.points.length; const Lc: number[] = [], A: number[] = [], r0s: number[] = [];
    const frames: { u: V3; v: V3 }[] = [];
    for (let q = 0; q < n; q++) {
      const a = b.points[Math.max(0, q - 3)], c = b.points[Math.min(n - 1, q + 3)];
      let t: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]; const tn = Math.hypot(...t) || 1; t = [t[0] / tn, t[1] / tn, t[2] / tn];
      const ref: V3 = Math.abs(t[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
      let u: V3 = [t[1] * ref[2] - t[2] * ref[1], t[2] * ref[0] - t[0] * ref[2], t[0] * ref[1] - t[1] * ref[0]];
      const un = Math.hypot(...u); u = [u[0] / un, u[1] / un, u[2] / un];
      const v: V3 = [t[1] * u[2] - t[2] * u[1], t[2] * u[0] - t[0] * u[2], t[0] * u[1] - t[1] * u[0]];
      frames.push({ u, v });
    }
    return { b, n, Lc, A, r0s, frames };
  });
  const at = (p: V3, u: V3, v: V3, x: number, y: number): V3 => [p[0] + u[0] * x + v[0] * y, p[1] + u[1] * x + v[1] * y, p[2] + u[2] * x + v[2] * y];
  // centre level per point
  for (const I of info) {
    for (let q = 0; q < I.n; q++) {
      const p = I.b.points[q], { u, v } = I.frames[q]; const r0 = Math.max(I.b.radii[q], spMin);
      const rc = Math.max(0.5 * r0, 0.8 * spMin); let s = 0, c = 0;
      for (let y = -rc; y <= rc; y += h) for (let x = -rc; x <= rc; x += h) if (x * x + y * y <= rc * rc) { const val = sample(at(p, u, v, x, y)); if (!Number.isNaN(val)) { s += val; c++; } }
      I.Lc.push(c ? s / c : Lglob); I.r0s.push(r0);
    }
  }
  // branch plateau: resolved branches (thick enough) use their own level; others inherit the parent's
  const Lc0: number[][] = info.map((I) => I.Lc.map((_, q) => {
    const w = I.Lc.slice(Math.max(0, q - 6), Math.min(I.n, q + 7)).sort((x, y) => x - y); return w[w.length >> 1];
  }));
  info.forEach((I, bi) => {
    const out: number[] = [];
    for (let q = 0; q < I.n; q++) {
      const p = I.b.points[q], { u, v } = I.frames[q]; const r0 = I.r0s[q];
      const W = 1.7 * r0 + 1.5 * spMin; let area = 0; const den = Lc0[bi][q] - bg;
      for (let y = -W; y <= W; y += h) for (let x = -W; x <= W; x += h) {
        const pp = at(p, u, v, x, y); if (labelAt(pp) !== bi) continue;
        const val = sample(pp); if (Number.isNaN(val)) continue;
        area += Math.min(1.5, (val - bg) / den) * h * h;
      }
      // a thin vessel blurred by the PSF never reaches its plateau: its centre level is bg + (L-bg)(1-exp(-r^2/2s^2)); undo
      let r2 = Math.max(area, 0) / Math.PI; const r2raw = r2;
      for (let it = 0; it < 6; it++) { const f = Math.max(0.4, 1 - Math.exp(-r2 / (2 * sigPsf * sigPsf))); r2 = r2raw * f; }
      out.push(Math.sqrt(r2));
    }
    // median filter along the branch
    if (Deno.env.get('BF_RAD')) console.log('branch', bi, 'raw radii', out.map((x) => x.toFixed(2)).join(' '));
    // near the tip the cap's partial volume shrinks the cross-section: hold the value from a little further in
    { let acc = 0; const n = out.length; for (let q = n - 1; q >= 0; q--) { acc += Math.hypot(...(I.b.points[q].map((x, d) => x - I.b.points[Math.min(n - 1, q + 1)][d]) as V3)); if (acc > 2.2 * spMin * 1.5 + 0.5) { for (let z = q + 1; z < n; z++) out[z] = Math.max(out[z], out[q]); break; } } }
    const lenB = I.b.points.reduce((acc, p, q) => q ? acc + Math.hypot(p[0] - I.b.points[q - 1][0], p[1] - I.b.points[q - 1][1], p[2] - I.b.points[q - 1][2]) : 0, 0);
    if (I.b.parent !== undefined && (lenB < 4.5 || I.b.inlet)) { const pr = branches[I.b.parent].radii[I.b.attach!]; I.b.radii = out.map(() => pr); return; }
    { // junction zone: the child's first points lie inside the parent's lumen, so the label split starves them; hold the value from where they leave it
      const par = I.b.parent !== undefined ? branches[I.b.parent] : undefined;
      if (par) {
        let zEnd = -1;
        for (let q = 0; q < out.length; q++) {
          let dm = 1e18, ri = 0; par.points.forEach((pp, k) => { const d = Math.hypot(pp[0] - I.b.points[q][0], pp[1] - I.b.points[q][1], pp[2] - I.b.points[q][2]); if (d < dm) { dm = d; ri = par.radii[k]; } });
          if (dm > 1.3 * ri + 0.5 * spMin) { zEnd = q; break; }
        }
        if (zEnd > 0) {
          const win = out.slice(Math.min(zEnd + 2, Math.max(0, out.length - 6)), Math.min(out.length, zEnd + 16)).sort((x, y) => x - y);
          const v = win[Math.min(win.length - 1, Math.floor(win.length * 0.75))];
          if (Deno.env.get('BF_RAD')) console.log('zone', bi, zEnd, v);
          let qe = Math.min(out.length, zEnd + 2); while (qe < out.length && out[qe] < 0.85 * v && qe < zEnd + 20) qe++;
          for (let q = 0; q < qe; q++) out[q] = v;
        }
      }
    }
    const w = 5; I.b.radii = out.map((_, q) => { const win = out.slice(Math.max(0, q - w), Math.min(out.length, q + w + 1)).sort((x, y) => x - y); return win[win.length >> 1]; });
  });
}

export function toTree(inp: any) {
  const br: Branch[] = inp.branches;
  const nodes: V3[] = []; const segments: { a: number; b: number; radius: number; length: number }[] = [];
  const nodeAt: Map<string, number> = new Map();
  const keyOf = (b: number, i: number) => b + ":" + i;
  // split points per branch
  const splits: Set<number>[] = br.map((b) => new Set([0, b.points.length - 1]));
  const parentOf = br.map((b, i) => {
    if (b.parent !== undefined && b.attach !== undefined) return { p: b.parent, a: b.attach };
    if (i === 0) return null;
    // fallback: nearest point on earlier branches
    let best = 1e18, bb = -1, bi = -1;
    for (let q = 0; q < br.length; q++) if (q !== i) br[q].points.forEach((p, k) => { const d = (p[0] - b.points[0][0]) ** 2 + (p[1] - b.points[0][1]) ** 2 + (p[2] - b.points[0][2]) ** 2; if (d < best) { best = d; bb = q; bi = k; } });
    return bb >= 0 ? { p: bb, a: bi } : null;
  });
  parentOf.forEach((p) => { if (p) splits[p.p].add(p.a); });
  // node ids: each (branch, split index); child's index 0 aliases to the parent's attach node
  const idOf = (b: number, i: number): number => {
    const k = keyOf(b, i); const ex = nodeAt.get(k); if (ex !== undefined) return ex;
    if (i === 0 && parentOf[b]) { const id = idOf(parentOf[b]!.p, parentOf[b]!.a); nodeAt.set(k, id); return id; }
    const id = nodes.length; nodes.push(br[b].points[i]); nodeAt.set(k, id); return id;
  };
  br.forEach((b, bi) => {
    const sp = [...splits[bi]].sort((x, y) => x - y);
    for (let s = 0; s + 1 < sp.length; s++) {
      const i0 = sp[s], i1 = sp[s + 1]; let len = 0; const rs: number[] = [];
      for (let q = i0; q < i1; q++) { const a = b.points[q], c = b.points[q + 1]; len += Math.hypot(a[0] - c[0], a[1] - c[1], a[2] - c[2]); }
      // radius of the segment: median away from the junction zones at its ends (the lumen swells there)
      const all: number[] = []; for (let q = i0; q <= i1; q++) all.push(b.radii[q]);
      const srt = all.slice().sort((x, y) => x - y); const rm = srt[srt.length >> 1];
      const zone = Math.min(0.3 * len, 1.3 * rm);
      let acc = 0; const arc: number[] = [0];
      for (let q = i0; q < i1; q++) { acc += Math.hypot(b.points[q + 1][0] - b.points[q][0], b.points[q + 1][1] - b.points[q][1], b.points[q + 1][2] - b.points[q][2]); arc.push(acc); }
      for (let q = i0; q <= i1; q++) if (arc[q - i0] >= zone && arc[q - i0] <= len - zone) rs.push(b.radii[q]);
      if (!rs.length) rs.push(rm);
      rs.sort((x, y) => x - y);
      const radius = rs[Math.floor(rs.length * 0.35)];
      const a = idOf(bi, i0), c = idOf(bi, i1);
      if (a === c || len <= 0) continue;
      segments.push({ a, b: c, radius, length: len });
    }
  });
  // inlet / outlets
  const near = (p: V3) => { let best = 1e18, id = 0; nodes.forEach((n, i) => { const d = (n[0] - p[0]) ** 2 + (n[1] - p[1]) ** 2 + (n[2] - p[2]) ** 2; if (d < best) { best = d; id = i; } }); return id; };
  const inlet = near((inp.inlet ?? br[0].points[0]) as V3);
  const outlets = (inp.outlets as V3[]).map(near);
  // orient segments away from the inlet
  const adj: number[][] = nodes.map(() => []); segments.forEach((s, i) => { adj[s.a].push(i); adj[s.b].push(i); });
  const seen = new Uint8Array(nodes.length); const stack = [inlet]; seen[inlet] = 1;
  while (stack.length) { const u = stack.pop()!; for (const si of adj[u]) { const s = segments[si]; if (s.b === u && !seen[s.a]) { const t = s.a; s.a = s.b; s.b = t; } const v = s.a === u ? s.b : s.a; if (s.a === u && !seen[v]) { seen[v] = 1; stack.push(v); } } }
  return { nodes, segments, inlet, outlets };
}
