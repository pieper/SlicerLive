// Mesh building and bookkeeping for the WebGPU soft-tissue solver (run.ts). The TypeScript twin of
// fem.py: same Kuhn split, same node order, same tables. This is set-up, not solver work.
//
// Elements are tetrahedra, linear (T4, 1 quadrature point) or quadratic (T10, 4 points). The solver
// needs two tables: G[e,q,a] = gradient of shape function a at point q, W[e,q] = weight x volume.

export type V3 = [number, number, number];
export interface Mesh { X: Float64Array; elems: Uint32Array; nn: number; N: number; E: number }
export interface Tables { G: Float64Array; W: Float64Array; vol: Float64Array; nq: number }

const PERMS: V3[] = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const ODD = [false, true, true, false, false, true];
const EDGES = [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]];
const GA = 0.5854101966249685, GB = 0.1381966011250105;

/** 6 tets x 4 corners x 3 offsets (0/1), positively oriented. */
export const KUHN: number[][][] = PERMS.map((p, t) => {
  const e = (a: number): number[] => [0, 1, 2].map((i) => (i === a ? 1 : 0));
  const v1 = e(p[0]), v2 = e(p[0]).map((x, i) => x + e(p[1])[i]);
  return ODD[t] ? [[0, 0, 0], v2, v1, [1, 1, 1]] : [[0, 0, 0], v1, v2, [1, 1, 1]];
});

/** Lattice coordinates (on the order-times-finer lattice) of the nodes of the 6 tets of one cell. */
function cellElems(i: number, j: number, k: number, order: number): number[][][] {
  return KUHN.map((tet) => {
    const c = tet.map((o) => [(i + o[0]) * order, (j + o[1]) * order, (k + o[2]) * order]);
    if (order === 1) return c;
    return c.concat(EDGES.map(([a, b]) => [(c[a][0] + c[b][0]) / 2, (c[a][1] + c[b][1]) / 2, (c[a][2] + c[b][2]) / 2]));
  });
}

/** Box [0,size] split into cells; nodes on the full lattice, index i + (n0+1)*(j + (n1+1)*k). */
export function gridMesh(size: number[], cells: number[], order: 1 | 2): Mesh {
  const n = cells.map((c) => c * order), nn = order === 1 ? 4 : 10;
  const N = (n[0] + 1) * (n[1] + 1) * (n[2] + 1), E = 6 * cells[0] * cells[1] * cells[2];
  const X = new Float64Array(3 * N), elems = new Uint32Array(E * nn);
  let p = 0;
  for (let k = 0; k <= n[2]; k++) for (let j = 0; j <= n[1]; j++) for (let i = 0; i <= n[0]; i++) {
    X[p++] = i * size[0] / n[0]; X[p++] = j * size[1] / n[1]; X[p++] = k * size[2] / n[2];
  }
  let e = 0;
  for (let i = 0; i < cells[0]; i++) for (let j = 0; j < cells[1]; j++) for (let k = 0; k < cells[2]; k++) {
    for (const tet of cellElems(i, j, k, order)) {
      for (let a = 0; a < nn; a++) elems[e * nn + a] = tet[a][0] + (n[0] + 1) * (tet[a][1] + (n[1] + 1) * tet[a][2]);
      e++;
    }
  }
  return { X, elems, nn, N, E };
}

/** T4 mesh of the voxels with label 1 (or of c^3-voxel blocks of them). Labels are i-fastest. */
export function voxelMesh(labels: Uint8Array, dims: number[], spacing: number[], c: number): Mesh & { cells: number } {
  let [ni, nj, nk] = dims;
  let lab = new Uint8Array(ni * nj * nk);
  for (let q = 0; q < lab.length; q++) lab[q] = labels[q] === 1 ? 1 : 0;
  if (c > 1) {
    const mi = Math.ceil(ni / c), mj = Math.ceil(nj / c), mk = Math.ceil(nk / c);
    const cnt = new Int32Array(mi * mj * mk);
    for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
      if (lab[i + ni * (j + nj * k)]) cnt[Math.floor(i / c) + mi * (Math.floor(j / c) + mj * Math.floor(k / c))]++;
    }
    lab = new Uint8Array(mi * mj * mk);
    // a block is meshed when at least t of its voxels are labelled; t is chosen so the meshed volume
    // is as close as possible to the labelled volume
    const c3 = c * c * c, above = new Float64Array(c3 + 2);
    let nvox = 0;
    for (let q = 0; q < cnt.length; q++) { above[cnt[q]]++; nvox += cnt[q]; }
    for (let t = c3 - 1; t >= 0; t--) above[t] += above[t + 1];
    let t = 1;
    for (let q = 2; q <= c3; q++) if (Math.abs(above[q] * c3 - nvox) < Math.abs(above[t] * c3 - nvox)) t = q;
    for (let q = 0; q < lab.length; q++) lab[q] = cnt[q] >= t ? 1 : 0;
    [ni, nj, nk] = [mi, mj, mk];
  }
  const d0 = ni + 1, d1 = nj + 1, d2 = nk + 1;
  const used = new Int32Array(d0 * d1 * d2);
  let cells = 0;
  for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    if (!lab[i + ni * (j + nj * k)]) continue;
    cells++;
    for (let o = 0; o < 8; o++) used[(i + (o & 1)) + d0 * ((j + ((o >> 1) & 1)) + d1 * (k + (o >> 2)))] = 1;
  }
  let N = 0;
  for (let q = 0; q < used.length; q++) used[q] = used[q] ? N++ : -1;
  const X = new Float64Array(3 * N);
  for (let k = 0; k < d2; k++) for (let j = 0; j < d1; j++) for (let i = 0; i < d0; i++) {
    const id = used[i + d0 * (j + d1 * k)];
    if (id >= 0) { X[3 * id] = i * spacing[0] * c; X[3 * id + 1] = j * spacing[1] * c; X[3 * id + 2] = k * spacing[2] * c; }
  }
  const elems = new Uint32Array(cells * 24);
  let e = 0;
  for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    if (!lab[i + ni * (j + nj * k)]) continue;
    for (const tet of KUHN) for (let a = 0; a < 4; a++) elems[e++] = used[(i + tet[a][0]) + d0 * ((j + tet[a][1]) + d1 * (k + tet[a][2]))];
  }
  return { X, elems, nn: 4, N, E: cells * 6, cells };
}

/** G (E,nq,nn,3), W (E,nq), vol (E), flat. */
export function elementTables(m: Mesh): Tables {
  const { X, elems, nn, E } = m, nq = nn === 4 ? 1 : 4;
  const G = new Float64Array(E * nq * nn * 3), W = new Float64Array(E * nq), vol = new Float64Array(E);
  const gL = new Float64Array(12);
  for (let e = 0; e < E; e++) {
    const v = [0, 1, 2, 3].map((a) => 3 * elems[e * nn + a]);
    // Dm columns = edges; rows of its inverse are grad L1..L3
    const a = X[v[1]] - X[v[0]], b = X[v[2]] - X[v[0]], c = X[v[3]] - X[v[0]];
    const d = X[v[1] + 1] - X[v[0] + 1], f = X[v[2] + 1] - X[v[0] + 1], g = X[v[3] + 1] - X[v[0] + 1];
    const h = X[v[1] + 2] - X[v[0] + 2], i = X[v[2] + 2] - X[v[0] + 2], j = X[v[3] + 2] - X[v[0] + 2];
    const det = a * (f * j - g * i) - b * (d * j - g * h) + c * (d * i - f * h);
    vol[e] = det / 6;
    const inv = [(f * j - g * i) / det, (c * i - b * j) / det, (b * g - c * f) / det,
      (g * h - d * j) / det, (a * j - c * h) / det, (c * d - a * g) / det,
      (d * i - f * h) / det, (b * h - a * i) / det, (a * f - b * d) / det];
    for (let k = 0; k < 3; k++) { gL[k] = -(inv[k] + inv[3 + k] + inv[6 + k]); for (let r = 0; r < 3; r++) gL[3 * (r + 1) + k] = inv[3 * r + k]; }
    if (nn === 4) {
      W[e] = vol[e];
      for (let q = 0; q < 12; q++) G[e * 12 + q] = gL[q];
      continue;
    }
    for (let q = 0; q < 4; q++) {
      W[e * 4 + q] = vol[e] / 4;
      const L = [GB, GB, GB, GB]; L[q] = GA;
      const o = ((e * 4 + q) * 10) * 3;
      for (let n = 0; n < 4; n++) for (let k = 0; k < 3; k++) G[o + 3 * n + k] = (4 * L[n] - 1) * gL[3 * n + k];
      EDGES.forEach(([p, r], mIdx) => { for (let k = 0; k < 3; k++) G[o + 3 * (4 + mIdx) + k] = 4 * (L[p] * gL[3 * r + k] + L[r] * gL[3 * p + k]); });
    }
  }
  return { G, W, vol, nq };
}

/** Row-sum lumping for T4; HRZ lumping for T10, which stays positive. */
export function lumpedMass(m: Mesh, vol: Float64Array, rho: number): Float64Array {
  const mass = new Float64Array(m.N);
  for (let e = 0; e < m.E; e++) for (let a = 0; a < m.nn; a++) {
    mass[m.elems[e * m.nn + a]] += rho * vol[e] * (m.nn === 4 ? 0.25 : a < 4 ? 1 / 36 : 4 / 27);
  }
  return mass;
}

/** CSR node -> flat index (e*nn + a) into the per-element force buffer. */
export function adjacency(m: Mesh): { start: Uint32Array; adj: Uint32Array } {
  const start = new Uint32Array(m.N + 1), n = m.E * m.nn;
  for (let q = 0; q < n; q++) start[m.elems[q] + 1]++;
  for (let i = 0; i < m.N; i++) start[i + 1] += start[i];
  const fill = start.slice(0, m.N), adj = new Uint32Array(n);
  for (let q = 0; q < n; q++) adj[fill[m.elems[q]]++] = q;
  return { start, adj };
}

/** Diagonal of the linear stiffness matrix per node and component (Jacobi preconditioner). */
export function diagStiffness(m: Mesh, t: Tables, mu: number, lam: number): Float64Array {
  const d = new Float64Array(3 * m.N);
  for (let e = 0; e < m.E; e++) for (let q = 0; q < t.nq; q++) for (let a = 0; a < m.nn; a++) {
    const o = ((e * t.nq + q) * m.nn + a) * 3, w = t.W[e * t.nq + q], n = 3 * m.elems[e * m.nn + a];
    const g2 = t.G[o] * t.G[o] + t.G[o + 1] * t.G[o + 1] + t.G[o + 2] * t.G[o + 2];
    for (let k = 0; k < 3; k++) d[n + k] += w * ((lam + mu) * t.G[o + k] * t.G[o + k] + mu * g2);
  }
  return d;
}

export function lame(E: number, nu: number): [number, number] {
  return [E / (2 * (1 + nu)), E * nu / ((1 + nu) * (1 - 2 * nu))];
}

/** Explicit steps needed inside one dt. Deterministic doubles, the same arithmetic as fem.py. */
export function stableSubsteps(dt: number, cell: number[], E: number, nu: number, rho: number, order: number): [number, number] {
  const [mu, lam] = lame(E, nu);
  const cp = Math.sqrt((lam + 2 * mu) / rho);
  const h = 1.0 / Math.sqrt(1.0 / (cell[0] * cell[0]) + 1.0 / (cell[1] * cell[1]) + 1.0 / (cell[2] * cell[2]));
  const crit = (order === 1 ? 0.5 : 0.3) * h / cp;
  return [Math.max(1, Math.ceil(dt / crit - 1e-9)), crit];
}

/** Frequency (Hz) of the dominant sinusoid in y(t): mean crossings, then a least-squares scan. */
export function fitFrequency(t: number[], y: number[]): number {
  const n = y.length, mid = 0.5 * (Math.max(...y) + Math.min(...y));
  const z = y.map((v) => v - mid);
  const cross = (up: boolean): number[] => {
    const tc: number[] = [];
    for (let i = 0; i + 1 < n; i++) {
      if (up ? (z[i] < 0 && z[i + 1] >= 0) : (z[i] * z[i + 1] < 0)) tc.push(t[i] - z[i] * (t[i + 1] - t[i]) / (z[i + 1] - z[i]));
    }
    return tc;
  };
  let tc = cross(true), w0: number;
  if (tc.length >= 2) w0 = 2 * Math.PI * (tc.length - 1) / (tc[tc.length - 1] - tc[0]);
  else { tc = cross(false); if (tc.length < 2) return NaN; w0 = Math.PI * (tc.length - 1) / (tc[tc.length - 1] - tc[0]); }
  const resid = (w: number): number => {
    // normal equations of y ~ a + b cos wt + c sin wt
    const A = [0, 0, 0, 0, 0, 0, 0, 0, 0], r = [0, 0, 0];
    let yy = 0;
    for (let i = 0; i < n; i++) {
      const b = [1, Math.cos(w * t[i]), Math.sin(w * t[i])];
      for (let p = 0; p < 3; p++) { r[p] += b[p] * y[i]; for (let q = 0; q < 3; q++) A[3 * p + q] += b[p] * b[q]; }
      yy += y[i] * y[i];
    }
    const det = A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6]);
    const c0 = (r[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (r[1] * A[8] - A[5] * r[2]) + A[2] * (r[1] * A[7] - A[4] * r[2])) / det;
    const c1 = (A[0] * (r[1] * A[8] - A[5] * r[2]) - r[0] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * r[2] - r[1] * A[6])) / det;
    const c2 = (A[0] * (A[4] * r[2] - r[1] * A[7]) - A[1] * (A[3] * r[2] - r[1] * A[6]) + r[0] * (A[3] * A[7] - A[4] * A[6])) / det;
    return yy - (c0 * r[0] + c1 * r[1] + c2 * r[2]);
  };
  let lo = 0.8 * w0, hi = 1.25 * w0;
  for (let it = 0; it < 6; it++) {
    let best = 0, bestR = Infinity;
    for (let k = 0; k <= 40; k++) { const r = resid(lo + (hi - lo) * k / 40); if (r < bestR) { bestR = r; best = k; } }
    const a = lo + (hi - lo) * Math.max(best - 1, 0) / 40, b = lo + (hi - lo) * Math.min(best + 1, 40) / 40;
    lo = a; hi = b;
  }
  return 0.5 * (lo + hi) / (2 * Math.PI);
}
