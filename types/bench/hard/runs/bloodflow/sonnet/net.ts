// Reduced-order network models: steady Poiseuille network, pulsatile three-element Windkessel
// outlets (exact linear-system solution), and scenarios.

export interface TreeSeg { a: number; b: number; radius: number; length: number }
export interface Tree { nodes: number[][]; segments: TreeSeg[]; inlet: number; outlets: number[] }

// ---------- dense LU ----------
export class LU {
  n: number; a: Float64Array; piv: Int32Array;
  constructor(A: Float64Array, n: number) {
    this.n = n; this.a = A; this.piv = new Int32Array(n);
    const a = this.a;
    for (let k = 0; k < n; k++) {
      let p = k, mx = Math.abs(a[k * n + k]);
      for (let i = k + 1; i < n; i++) { const v = Math.abs(a[i * n + k]); if (v > mx) { mx = v; p = i; } }
      if (mx === 0) throw new Error("singular matrix");
      this.piv[k] = p;
      if (p !== k) for (let j = 0; j < n; j++) { const t = a[k * n + j]; a[k * n + j] = a[p * n + j]; a[p * n + j] = t; }
      const d = a[k * n + k];
      for (let i = k + 1; i < n; i++) {
        const f = (a[i * n + k] /= d);
        if (f !== 0) { const ri = i * n, rk = k * n; for (let j = k + 1; j < n; j++) a[ri + j] -= f * a[rk + j]; }
      }
    }
  }
  solve(b: Float64Array): Float64Array {
    const n = this.n, a = this.a, x = Float64Array.from(b);
    for (let k = 0; k < n; k++) { const p = this.piv[k]; if (p !== k) { const t = x[k]; x[k] = x[p]; x[p] = t; } }
    for (let i = 1; i < n; i++) { let s = x[i]; const r = i * n; for (let j = 0; j < i; j++) s -= a[r + j] * x[j]; x[i] = s; }
    for (let i = n - 1; i >= 0; i--) { let s = x[i]; const r = i * n; for (let j = i + 1; j < n; j++) s -= a[r + j] * x[j]; x[i] = s / a[r + i]; }
    return x;
  }
}

function matmul(A: Float64Array, B: Float64Array, n: number): Float64Array {
  const C = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) {
    const a = A[i * n + k]; if (a === 0) continue;
    for (let j = 0; j < n; j++) C[i * n + j] += a * B[k * n + j];
  }
  return C;
}

export function expm(M: Float64Array, n: number): Float64Array {
  let nrm = 0;
  for (let j = 0; j < n; j++) { let s = 0; for (let i = 0; i < n; i++) s += Math.abs(M[i * n + j]); nrm = Math.max(nrm, s); }
  let sq = 0; while (nrm > 0.25) { nrm /= 2; sq++; }
  const sc = Math.pow(2, -sq);
  const A = M.map((v) => v * sc);
  const R = new Float64Array(n * n); for (let i = 0; i < n; i++) R[i * n + i] = 1;
  let T = Float64Array.from(R);
  for (let k = 1; k <= 20; k++) {
    T = matmul(T, A, n); for (let i = 0; i < T.length; i++) T[i] /= k;
    for (let i = 0; i < T.length; i++) R[i] += T[i];
  }
  let E = R; for (let s = 0; s < sq; s++) E = matmul(E, E, n);
  return E;
}

// ---------- network ----------
export function segResistance(s: TreeSeg, mu: number): number {
  return (8 * mu * s.length) / (Math.PI * Math.pow(s.radius, 4));
}

interface Bc { node: number; R: number; Pd: number }

/** Build the nodal matrix: conductances + for each outlet (R>0) a conductance to its source, R=0 -> Dirichlet. */
class Net {
  n: number; g: Float64Array; tree: Tree;
  constructor(tree: Tree, res: number[]) {
    this.tree = tree; this.n = tree.nodes.length;
    this.g = Float64Array.from(res, (r) => 1 / r);
  }
  incident(node: number, P: Float64Array): number { // current flowing from tree into node via segments
    let s = 0;
    const segs = this.tree.segments;
    for (let i = 0; i < segs.length; i++) {
      const sg = segs[i];
      if (sg.a === node) s += this.g[i] * (P[sg.b] - P[node]);
      if (sg.b === node) s += this.g[i] * (P[sg.a] - P[node]);
    }
    return s;
  }
  matrix(outRes: number[], outNodes: number[]): { A: Float64Array; dir: boolean[] } {
    const n = this.n, A = new Float64Array(n * n), dir: boolean[] = new Array(n).fill(false);
    for (let i = 0; i < this.tree.segments.length; i++) {
      const s = this.tree.segments[i], g = this.g[i];
      A[s.a * n + s.a] += g; A[s.b * n + s.b] += g; A[s.a * n + s.b] -= g; A[s.b * n + s.a] -= g;
    }
    for (let k = 0; k < outNodes.length; k++) if (outRes[k] <= 0) dir[outNodes[k]] = true;
    for (let k = 0; k < outNodes.length; k++) if (outRes[k] > 0 && !dir[outNodes[k]]) A[outNodes[k] * n + outNodes[k]] += 1 / outRes[k];
    for (let i = 0; i < n; i++) if (dir[i]) { for (let j = 0; j < n; j++) A[i * n + j] = 0; A[i * n + i] = 1; }
    return { A, dir };
  }
}

export function steady(inp: any) {
  const tree: Tree = inp.tree, mu: number = inp.viscosity, Q: number = inp.inflow;
  const res = tree.segments.map((s) => segResistance(s, mu));
  const net = new Net(tree, res);
  const outs: Bc[] = (inp.outlets as any[]).map((o) => ({ node: o.node, R: o.resistance ?? o.R ?? 0, Pd: o.pressure ?? o.Pd ?? 0 }));
  const { A, dir } = net.matrix(outs.map((o) => o.R), outs.map((o) => o.node));
  const n = net.n, b = new Float64Array(n);
  b[tree.inlet] += Q;
  for (const o of outs) {
    if (o.R > 0 && !dir[o.node]) b[o.node] += o.Pd / o.R;
  }
  for (const o of outs) if (o.R <= 0) b[o.node] = o.Pd;
  const P = new LU(A, n).solve(b);
  const flow = tree.segments.map((s, i) => net.g[i] * (P[s.a] - P[s.b]));
  return { pressure: Array.from(P), flow };
}

export interface PulsInput {
  tree: Tree; viscosity: number; period: number; inflow: number[];
  outlets: { node: number; Rp: number; C: number; Rd: number; pressure: number }[]; samples: number;
}

export interface PulsResult { t: number[]; inletP: number[]; outQ: number[][]; fineP: Float64Array; fineQ: Float64Array[]; fineT: number }

/** resistances may be overridden (stenoses). */
export function pulsatile(inp: PulsInput, segRes?: number[]): PulsResult {
  const tree = inp.tree, mu = inp.viscosity, T = inp.period, Qs = inp.inflow, m = Qs.length;
  const res = segRes ?? tree.segments.map((s) => segResistance(s, mu));
  const outs = inp.outlets, K = outs.length;
  const net = new Net(tree, res);
  const n = net.n;
  const { A, dir } = net.matrix(outs.map((o) => o.Rp), outs.map((o) => o.node));
  const lu = new LU(A, n);
  const nodeOf = outs.map((o) => o.node);
  // response to unit Q and unit Pc_k
  const respond = (inletQ: number, k: number): { P: Float64Array } => {
    const b = new Float64Array(n);
    b[tree.inlet] += inletQ;
    if (k >= 0) {
      const o = outs[k];
      if (o.Rp > 0 && !dir[o.node]) b[o.node] += 1 / o.Rp; else b[o.node] = 1;
    }
    return { P: lu.solve(b) };
  };
  const rQ = respond(1, -1).P;
  const rK: Float64Array[] = []; for (let k = 0; k < K; k++) rK.push(respond(0, k).P);
  const qOfP = (P: Float64Array) => nodeOf.map((nd) => net.incident(nd, P));
  const qQ = qOfP(rQ); const qK = rK.map(qOfP); // qK[j][k] = dq_k/dPc_j
  const nz = K + 3;
  const Bm = new Float64Array(nz * nz);
  const fQ = new Float64Array(K), cc = new Float64Array(K);
  // the periodic map for a given period
  const Fm = new Float64Array(K * K);
  for (let k = 0; k < K; k++) {
    const o = outs[k];
    for (let j = 0; j < K; j++) Fm[k * K + j] = qK[j][k] / o.C;
    Fm[k * K + k] -= 1 / (o.C * o.Rd);
    fQ[k] = qQ[k] / o.C;
    cc[k] = o.pressure / (o.C * o.Rd);
  }
  const Nstep = m * Math.max(1, Math.ceil(4096 / m));
  const h = T / Nstep;
  for (let k = 0; k < K; k++) {
    for (let j = 0; j < K; j++) Bm[k * nz + j] = Fm[k * K + j];
    Bm[k * nz + K] = fQ[k]; Bm[k * nz + K + 2] = cc[k];
  }
  Bm[K * nz + K + 1] = 1;
  const E = expm(Bm.map((v) => v * h), nz);
  const stepQ = (idx: number) => { // inflow at step index idx (0..Nstep), slope per second on the interval
    const per = Nstep / m; const j = Math.floor(idx / per); const f = (idx - j * per) / per;
    const q0 = Qs[j % m], q1 = Qs[(j + 1) % m];
    return { q: q0 + (q1 - q0) * f, s: (q1 - q0) / (T / m) };
  };
  const stepOnce = (x: Float64Array, idx: number): Float64Array => {
    const { q, s } = stepQ(idx), y = new Float64Array(K);
    for (let i = 0; i < K; i++) {
      let v = E[i * nz + K] * q + E[i * nz + K + 1] * s + E[i * nz + K + 2];
      for (let j = 0; j < K; j++) v += E[i * nz + j] * x[j];
      y[i] = v;
    }
    return y;
  };
  // psi: run from zero; Phi = A^Nstep
  let x = new Float64Array(K);
  for (let i = 0; i < Nstep; i++) x = stepOnce(x, i);
  const Ak = new Float64Array(K * K);
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) Ak[i * K + j] = E[i * nz + j];
  let Phi = new Float64Array(K * K); for (let i = 0; i < K; i++) Phi[i * K + i] = 1;
  let base = Ak, e = Nstep;
  while (e > 0) { if (e & 1) Phi = matmul(Phi, base, K); base = matmul(base, base, K); e >>= 1; }
  const IP = new Float64Array(K * K);
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) IP[i * K + j] = (i === j ? 1 : 0) - Phi[i * K + j];
  let x0 = new LU(IP, K).solve(x);
  // trajectory
  const X: Float64Array[] = [x0];
  for (let i = 0; i < Nstep; i++) X.push(stepOnce(X[i], i));
  const Qat = (t: number) => { // linear interp periodic
    const u = ((t / T) % 1 + 1) % 1 * m; const j = Math.floor(u), f = u - j; return Qs[j % m] * (1 - f) + Qs[(j + 1) % m] * f;
  };
  const inletOf = (Pc: ArrayLike<number>, q: number) => { let v = rQ[tree.inlet] * q; for (let k = 0; k < K; k++) v += rK[k][tree.inlet] * Pc[k]; return v; };
  const outOf = (Pc: ArrayLike<number>, q: number) => { const r: number[] = []; for (let k = 0; k < K; k++) { let v = qQ[k] * q; for (let j = 0; j < K; j++) v += qK[j][k] * Pc[j]; r.push(v); } return r; };
  // fine series (Nstep+1 points)
  const fineP = new Float64Array(Nstep + 1), fineQ = Array.from({ length: K }, () => new Float64Array(Nstep + 1));
  for (let i = 0; i <= Nstep; i++) {
    const q = Qat(i * h); fineP[i] = inletOf(X[i], q);
    const o = outOf(X[i], q); for (let k = 0; k < K; k++) fineQ[k][i] = o[k];
  }
  // requested samples via Hermite on Pc
  const nS = inp.samples, t: number[] = [], inletP: number[] = [], outQ: number[][] = Array.from({ length: K }, () => []);
  const deriv = (xx: Float64Array, q: number) => { const d = new Float64Array(K); for (let i = 0; i < K; i++) { let v = fQ[i] * q + cc[i]; for (let j = 0; j < K; j++) v += Fm[i * K + j] * xx[j]; d[i] = v; } return d; };
  for (let s = 0; s < nS; s++) {
    const ts = s * T / nS; t.push(ts);
    const u = ts / h; let i = Math.min(Math.floor(u + 1e-9), Nstep - 1); const f = u - i;
    const x0_ = X[i], x1_ = X[i + 1], d0 = deriv(x0_, Qat(i * h)), d1 = deriv(x1_, Qat((i + 1) * h));
    const Pc = new Float64Array(K);
    const h00 = 2 * f ** 3 - 3 * f ** 2 + 1, h10 = f ** 3 - 2 * f ** 2 + f, h01 = -2 * f ** 3 + 3 * f ** 2, h11 = f ** 3 - f ** 2;
    for (let k = 0; k < K; k++) Pc[k] = h00 * x0_[k] + h10 * h * d0[k] + h01 * x1_[k] + h11 * h * d1[k];
    const q = Qat(ts);
    inletP.push(inletOf(Pc, q)); const o = outOf(Pc, q); for (let k = 0; k < K; k++) outQ[k].push(o[k]);
  }
  return { t, inletP, outQ, fineP, fineQ, fineT: T };
}

export function pulsatileCmd(inp: PulsInput) {
  const r = pulsatile(inp);
  return { t: r.t, inletPressure: r.inletP, outletFlow: r.outQ };
}

export function scenarios(inp: any) {
  const base: PulsInput = inp;
  const out: any[] = [];
  for (const sc of inp.scenarios ?? []) {
    const iS = sc.inflowScale ?? 1, hr = sc.heartRateScale ?? 1, rd = sc.distalResistanceScale ?? 1;
    const res = base.tree.segments.map((s) => segResistance(s, base.viscosity));
    for (const st of sc.stenoses ?? []) {
      const s = base.tree.segments[st.segment];
      const r0 = (8 * base.viscosity * s.length * st.lengthFraction) / (Math.PI * Math.pow(s.radius, 4));
      const r1 = (8 * base.viscosity * s.length * st.lengthFraction) / (Math.PI * Math.pow(s.radius * (1 - st.diameterReduction), 4));
      res[st.segment] += r1 - r0;
    }
    const p: PulsInput = {
      ...base, period: base.period / hr, inflow: base.inflow.map((q) => q * iS),
      outlets: base.outlets.map((o) => ({ ...o, Rd: o.Rd * rd })), samples: 1,
    };
    const r = pulsatile(p, res);
    const N = r.fineP.length - 1;
    const mean = (a: Float64Array) => { let s = 0; for (let i = 0; i < N; i++) s += 0.5 * (a[i] + a[i + 1]); return s / N; };
    let mx = -Infinity, mn = Infinity;
    for (let i = 0; i < N; i++) { mx = Math.max(mx, r.fineP[i]); mn = Math.min(mn, r.fineP[i]); }
    out.push({
      name: sc.name, meanInletPressure: mean(r.fineP), systolicInletPressure: mx, diastolicInletPressure: mn,
      meanOutletFlow: r.fineQ.map(mean),
    });
  }
  return { scenarios: out };
}
