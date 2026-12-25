// Centreline extraction from a CT angiogram (HU) with a seed in the inlet lumen.
//
// 1. Gaussian smoothing; lumen = smoothed HU between the half-way level (vessel, soft tissue) and an
//    upper bound (vessel level + half the contrast above tissue), which excludes bone that is brighter.
// 2. Connected component of the seed.
// 3. Geodesic distance (mm, Dijkstra over the 26-neighbourhood) from the seed voxel. Bands of this
//    distance are cross-sections of the lumen: each band component gives a centroid (centreline point)
//    and a radius from the Euclidean distance transform (largest distance inside the component).
// 4. Band components are linked into a tree (parent = the previous band with most shared voxels);
//    branch points are components with two or more children, tips have none.
// 5. Short terminal spurs are pruned; branches between junctions/tips are output as polylines
//    resampled to at most 1 mm, with smoothed centroids and median radii. Tips are outlets, except the
//    upstream stub of the seed (the inlet).
import { ijkToRas, rasToIjk, type Volume } from "./volume.ts";

const TISSUE_HU = 50;
const PRUNE_R = 1.0;
const PRUNE_MM = 1.0;
const CORE = 0.95; // band centre: centroid of voxels at least this fraction of the band maximum distance

function gaussian(src: Float32Array, dims: number[], sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(2 * sigma));
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
  const s = k.reduce((a, b) => a + b, 0);
  for (let i = 0; i < k.length; i++) k[i] /= s;
  let a = Float32Array.from(src);
  let b = new Float32Array(a.length);
  const strides = [1, dims[0], dims[0] * dims[1]];
  for (let ax = 0; ax < 3; ax++) {
    const st = strides[ax], nax = dims[ax];
    for (let idx = 0; idx < a.length; idx++) {
      const c = Math.floor(idx / st) % nax;
      let acc = 0;
      for (let o = -r; o <= r; o++) {
        const cc = Math.min(nax - 1, Math.max(0, c + o));
        acc += k[o + r] * a[idx + (cc - c) * st];
      }
      b[idx] = acc;
    }
    [a, b] = [b, a];
  }
  return a;
}

/** Felzenszwalb-Huttenlocher 1-D squared distance transform; result in d. */
function edt1d(f: Float64Array, d: Float64Array, v: Int32Array, z: Float64Array, n: number, s2: number) {
  let k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let sk: number;
    for (;;) {
      const p = v[k];
      sk = (f[q] + q * q * s2 - (f[p] + p * p * s2)) / (2 * s2 * (q - p));
      if (sk <= z[k]) k--; else break;
    }
    k++; v[k] = q; z[k] = sk; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) * s2 + f[p];
  }
}

/** Euclidean distance (mm) from each foreground voxel to the nearest background voxel (outside = background). */
function distanceMm(fg: Uint8Array, D: number[], sp: number[]): Float32Array {
  const [n0, n1, n2] = D;
  const N = n0 * n1 * n2;
  const f = new Float64Array(N);
  for (let i = 0; i < N; i++) f[i] = fg[i] ? 1e12 : 0;
  const maxN = Math.max(n0, n1, n2);
  const buf = new Float64Array(maxN), dd = new Float64Array(maxN), vv = new Int32Array(maxN), zz = new Float64Array(maxN + 1);
  const strides = [1, n0, n0 * n1];
  for (let ax = 0; ax < 3; ax++) {
    const st = strides[ax], L = D[ax], s2 = sp[ax] * sp[ax];
    const outer = N / L;
    for (let o = 0; o < outer; o++) {
      let base: number;
      if (ax === 0) base = o * n0;
      else if (ax === 1) base = (o % n0) + Math.floor(o / n0) * n0 * n1;
      else base = o;
      for (let q = 0; q < L; q++) buf[q] = f[base + q * st];
      edt1d(buf, dd, vv, zz, L, s2);
      for (let q = 0; q < L; q++) f[base + q * st] = dd[q];
    }
  }
  const out = new Float32Array(N);
  for (let i = 0; i < N; i++) out[i] = fg[i] ? Math.sqrt(f[i]) : 0;
  return out;
}

function median(a: number[]): number { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; }

/** Resample a polyline to spacing <= 1 mm, keeping both ends. */
function resample(pts: number[][], rad: number[]): { points: number[][]; radii: number[] } {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]));
  const L = cum[cum.length - 1];
  if (pts.length < 2 || L === 0) return { points: [pts[0]], radii: [rad[0]] };
  const n = Math.max(1, Math.ceil(L / 0.9));
  const points: number[][] = [], radii: number[] = [];
  let seg = 0;
  for (let s = 0; s <= n; s++) {
    const target = (L * s) / n;
    while (seg < pts.length - 2 && cum[seg + 1] < target) seg++;
    const l0 = cum[seg], l1 = cum[seg + 1], t = l1 > l0 ? (target - l0) / (l1 - l0) : 0;
    const f = Math.min(1, Math.max(0, t));
    points.push([0, 1, 2].map((c) => pts[seg][c] + f * (pts[seg + 1][c] - pts[seg][c])));
    radii.push(rad[seg] + f * (rad[seg + 1] - rad[seg]));
  }
  return { points, radii };
}

export interface Extraction { branches: { points: number[][]; radii: number[] }[]; outlets: number[][]; }

interface BandNode { level: number; centre: number[]; radius: number; parent: number; children: number[]; alive: boolean; }

export function extractCenterlines(vol: Volume, seed: number[], opts: { hu?: number } = {}): Extraction {
  const D = vol.dims as number[];
  const M = vol.ijkToRAS;
  const N = D[0] * D[1] * D[2];
  const sm = gaussian(Float32Array.from(vol.data as Float32Array), D, 0.7);
  const sp = [0, 1, 2].map((c) => Math.hypot(M[0][c], M[1][c], M[2][c]));
  const minSp = Math.min(...sp);
  const idx = (i: number, j: number, k: number) => i + D[0] * (j + D[1] * k);
  const ijkOf = (n: number) => [n % D[0], Math.floor(n / D[0]) % D[1], Math.floor(n / (D[0] * D[1]))];
  const inside = (i: number, j: number, k: number) => i >= 0 && j >= 0 && k >= 0 && i < D[0] && j < D[1] && k < D[2];
  const sIjk = rasToIjk(M, seed).map((v) => Math.round(v));

  // vessel level: median of smoothed HU in a 2-voxel sphere around the seed
  const near: number[] = [];
  for (let dk = -2; dk <= 2; dk++) for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) {
    if (di * di + dj * dj + dk * dk > 4) continue;
    const i = sIjk[0] + di, j = sIjk[1] + dj, k = sIjk[2] + dk;
    if (inside(i, j, k)) near.push(sm[idx(i, j, k)]);
  }
  const v = opts.hu ?? Math.min(450, Math.max(250, median(near)));
  const lo = 0.5 * (v + TISSUE_HU);
  const hi = v + 0.75 * (v - TISSUE_HU);
  const inMask = new Uint8Array(N);
  for (let n = 0; n < N; n++) inMask[n] = sm[n] >= lo && sm[n] <= hi ? 1 : 0;

  // seed voxel: nearest lumen voxel within 3 voxels of the seed
  let start = -1, bestD = Infinity;
  for (let dk = -3; dk <= 3; dk++) for (let dj = -3; dj <= 3; dj++) for (let di = -3; di <= 3; di++) {
    const i = sIjk[0] + di, j = sIjk[1] + dj, k = sIjk[2] + dk;
    if (!inside(i, j, k)) continue;
    const n = idx(i, j, k);
    const d2 = di * di + dj * dj + dk * dk;
    if (inMask[n] && d2 < bestD) { bestD = d2; start = n; }
  }
  if (start < 0) throw new Error("seed is not inside a vessel-intensity voxel");

  // connected component (26) of the seed
  const comp = new Uint8Array(N);
  const q: number[] = [start]; comp[start] = 1;
  for (let h = 0; h < q.length; h++) {
    const [i, j, k] = ijkOf(q[h]);
    for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      if (!di && !dj && !dk) continue;
      const a = i + di, b = j + dj, c = k + dk;
      if (!inside(a, b, c)) continue;
      const m = idx(a, b, c);
      if (inMask[m] && !comp[m]) { comp[m] = 1; q.push(m); }
    }
  }
  const dt = distanceMm(comp, D, sp);

  // geodesic distance (mm) from the seed over the component (Dijkstra, binary heap)
  const G = new Float64Array(N).fill(Infinity);
  G[start] = 0;
  const heap: [number, number][] = [[0, start]];
  const push = (e: [number, number]) => {
    heap.push(e); let c = heap.length - 1;
    while (c > 0) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; }
  };
  const pop = (): [number, number] => {
    const top = heap[0]; const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last; let c = 0;
      for (;;) {
        const l = 2 * c + 1, r = l + 1; let m = c;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === c) break;
        [heap[m], heap[c]] = [heap[c], heap[m]]; c = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [dg, p] = pop();
    if (dg > G[p]) continue;
    const [i, j, k] = ijkOf(p);
    for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      if (!di && !dj && !dk) continue;
      const a = i + di, b = j + dj, c = k + dk;
      if (!inside(a, b, c)) continue;
      const m = idx(a, b, c);
      if (!comp[m]) continue;
      const nd = dg + Math.hypot(di * sp[0], dj * sp[1], dk * sp[2]);
      if (nd < G[m]) { G[m] = nd; push([nd, m]); }
    }
  }

  // bands of geodesic distance (width two voxels > largest 26-neighbour step) -> connected components
  const w = 1.0 * minSp; // band width: one voxel (bands of 26-neighbour steps are linked over two levels)
  const level = new Int32Array(N).fill(-1);
  const members: number[] = [];
  for (let n = 0; n < N; n++) if (comp[n]) { level[n] = Math.floor(G[n] / w); members.push(n); }
  const label = new Int32Array(N).fill(-1);
  const nodes: BandNode[] = [];
  const voxelsOf: number[][] = [];
  members.sort((x, y) => level[x] - level[y]);
  for (const s0 of members) {
    if (label[s0] >= 0) continue;
    const id = nodes.length;
    const vox = [s0]; label[s0] = id;
    for (let h = 0; h < vox.length; h++) {
      const [i, j, k] = ijkOf(vox[h]);
      for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj && !dk) continue;
        const a = i + di, b = j + dj, c = k + dk;
        if (!inside(a, b, c)) continue;
        const m = idx(a, b, c);
        if (comp[m] && label[m] < 0 && level[m] === level[s0]) { label[m] = id; vox.push(m); }
      }
    }
    let mdt = 0;
    for (const p of vox) if (dt[p] > mdt) mdt = dt[p];
    // centre: centroid of the core (distance at least 60% of the band maximum), robust to a cut lumen
    let sx = 0, sy = 0, sz = 0, cn = 0;
    for (const p of vox) {
      if (dt[p] < CORE * mdt) continue;
      const [i, j, k] = ijkOf(p);
      sx += i; sy += j; sz += k; cn++;
    }
    const cIjk = [sx / cn, sy / cn, sz / cn];
    nodes.push({ level: level[s0], centre: ijkToRas(M, cIjk), radius: mdt, parent: -1, children: [], alive: true });
    voxelsOf.push(vox);
  }
  // link each band component to the previous band that shares the most voxel adjacencies
  for (let id = 0; id < nodes.length; id++) {
    if (nodes[id].level === 0) continue;
    const votes = new Map<number, number>();
    for (const p of voxelsOf[id]) {
      const [i, j, k] = ijkOf(p);
      for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const a = i + di, b = j + dj, c = k + dk;
        if (!inside(a, b, c)) continue;
        const m = idx(a, b, c);
        if (label[m] >= 0 && nodes[label[m]].level < nodes[id].level && nodes[label[m]].level >= nodes[id].level - 2) votes.set(label[m], (votes.get(label[m]) ?? 0) + 1);
      }
    }
    let best = -1, bv = 0;
    for (const [pid, cnt] of votes) if (cnt > bv) { bv = cnt; best = pid; }
    if (best >= 0) { nodes[id].parent = best; nodes[best].children.push(id); }
  }
  const rootId = label[start];
  // prune short terminal spurs (a tip whose chain to the nearest junction is shorter than its radius + 1 mm)
  const chainUp = (tip: number) => {
    const chain = [tip];
    let cur = tip;
    while (nodes[cur].parent >= 0 && nodes[nodes[cur].parent].children.filter((c) => nodes[c].alive).length === 1 && nodes[cur].parent !== rootId) {
      cur = nodes[cur].parent; chain.push(cur);
    }
    return { chain, top: nodes[cur].parent };
  };
  const dist = (a: number, b: number) => Math.hypot(nodes[a].centre[0] - nodes[b].centre[0], nodes[a].centre[1] - nodes[b].centre[1], nodes[a].centre[2] - nodes[b].centre[2]);
  let changed = true;
  while (changed) {
    changed = false;
    for (let id = 0; id < nodes.length; id++) {
      if (!nodes[id].alive || id === rootId || nodes[id].children.some((c) => nodes[c].alive)) continue;
      const { chain, top } = chainUp(id);
      let len = 0;
      for (let t = 0; t + 1 < chain.length; t++) len += dist(chain[t], chain[t + 1]);
      if (top >= 0) len += dist(chain[chain.length - 1], top);
      if (top >= 0 && len < PRUNE_R * nodes[id].radius + PRUNE_MM) {
        // the chain's top keeps its other children; remove the chain only
        for (const c of chain) nodes[c].alive = false;
        changed = true;
      }
    }
  }
  const alive = (a: number) => nodes[a].alive;
  const kids = (a: number) => nodes[a].children.filter(alive);
  const isEnd = (a: number) => a === rootId || kids(a).length !== 1;
  // inlet stub: a tip reached from the root without a junction, when the root has other branches
  const stub = new Set<number>();
  if (rootId >= 0 && kids(rootId).length >= 2) {
    for (const c of kids(rootId)) {
      let cur = c;
      while (kids(cur).length === 1) cur = kids(cur)[0];
      if (kids(cur).length === 0) stub.add(cur);
    }
  }
  const branches: { points: number[][]; radii: number[] }[] = [];
  const outlets: number[][] = [];
  if (rootId >= 0) {
    for (let id = 0; id < nodes.length; id++) {
      if (!nodes[id].alive || !isEnd(id)) continue;
      for (const c of kids(id)) {
        const seq = [id, c];
        let cur = c;
        while (!isEnd(cur)) { cur = kids(cur)[0]; seq.push(cur); }
        const pts = seq.map((x) => nodes[x].centre);
        const rad = seq.map((x) => nodes[x].radius);
        const sm2 = pts.map((p, i) => {
          if (i === 0 || i === pts.length - 1) return p;
          const lo2 = Math.max(0, i - 2), hi2 = Math.min(pts.length - 1, i + 2);
          const acc = [0, 0, 0];
          for (let t = lo2; t <= hi2; t++) for (let cc = 0; cc < 3; cc++) acc[cc] += pts[t][cc];
          return acc.map((x2) => x2 / (hi2 - lo2 + 1));
        });
        const rs = rad.map((_, i) => median(rad.slice(Math.max(0, i - 2), Math.min(rad.length, i + 3))));
        branches.push(resample(sm2, rs));
        const tip = seq[seq.length - 1];
        if (kids(tip).length === 0 && !stub.has(tip)) outlets.push(nodes[tip].centre);
      }
    }
  }
  return { branches, outlets };
}
