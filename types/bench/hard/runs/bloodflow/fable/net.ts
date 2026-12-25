// Reduced-order (0D / lumped) blood-flow network: rigid Poiseuille tubes, resistive or
// three-element Windkessel outlets. Units: mm, s, g  ->  Pa, mm^3/s, Pa.s/mm^3, mm^3/Pa.

export interface Segment { a: number; b: number; radius: number; length: number }
export interface Tree { nodes: number[][]; segments: Segment[]; inlet: number; outlets: number[] }
export interface Stenosis { segment: number; lengthFraction: number; diameterReduction: number }

/** Poiseuille resistance of every segment, with optional stenoses (viscous loss only). */
export function segmentResistances(tree: Tree, mu: number, stenoses: Stenosis[] = []): Float64Array {
  const R = new Float64Array(tree.segments.length);
  const k = 8 * mu / Math.PI;
  const by = new Map<number, Stenosis[]>();
  for (const s of stenoses) { if (!by.has(s.segment)) by.set(s.segment, []); by.get(s.segment)!.push(s); }
  tree.segments.forEach((s, i) => {
    const r4 = Math.pow(s.radius, 4);
    let healthy = 1, r = 0;
    for (const st of by.get(i) ?? []) {
      const f = Math.min(Math.max(st.lengthFraction ?? 0, 0), 1), d = st.diameterReduction ?? 0;
      healthy -= f;
      r += k * s.length * f / Math.pow(s.radius * (1 - d), 4);
    }
    R[i] = r + k * s.length * Math.max(healthy, 0) / r4;
  });
  return R;
}

/** Dense LU with partial pivoting, reusable for many right-hand sides. */
class LU {
  n: number; a: Float64Array; piv: Int32Array;
  constructor(a: Float64Array, n: number) {
    this.n = n; this.a = a; this.piv = new Int32Array(n);
    for (let c = 0; c < n; c++) {
      let p = c, best = Math.abs(a[c * n + c]);
      for (let r = c + 1; r < n; r++) { const v = Math.abs(a[r * n + c]); if (v > best) { best = v; p = r; } }
      this.piv[c] = p;
      if (best === 0) throw new Error("singular network (no path from the inlet to any outlet?)");
      if (p !== c) for (let j = 0; j < n; j++) { const t = a[c * n + j]; a[c * n + j] = a[p * n + j]; a[p * n + j] = t; }
      const d = a[c * n + c];
      for (let r = c + 1; r < n; r++) {
        const f = a[r * n + c] / d;
        if (f === 0) continue;
        a[r * n + c] = f;
        const ro = r * n, co = c * n;
        for (let j = c + 1; j < n; j++) a[ro + j] -= f * a[co + j];
      }
    }
  }
  solve(b: Float64Array): Float64Array {
    const n = this.n, a = this.a, x = Float64Array.from(b);
    for (let c = 0; c < n; c++) { const p = this.piv[c]; if (p !== c) { const t = x[c]; x[c] = x[p]; x[p] = t; } }
    for (let c = 0; c < n; c++) {
      const xc = x[c];
      if (xc !== 0) for (let r = c + 1; r < n; r++) x[r] -= a[r * n + c] * xc;
    }
    for (let c = n - 1; c >= 0; c--) {
      let s = x[c];
      for (let j = c + 1; j < n; j++) s -= a[c * n + j] * x[j];
      x[c] = s / a[c * n + c];
    }
    return x;
  }
}

export interface OutletBC { node: number; R: number }

/** Linear response of the resistive network.
 *  Each outlet k is a resistance R_k (0 = direct connection) to an external pressure P_k.
 *  Node pressures p = pQ * Q + sum_k pP[k] * P_k. */
export class Network {
  n: number; tree: Tree; Rseg: Float64Array; outlets: OutletBC[];
  pQ: Float64Array; pP: Float64Array[];
  constructor(tree: Tree, Rseg: Float64Array, outlets: OutletBC[]) {
    const n = tree.nodes.length;
    this.n = n; this.tree = tree; this.Rseg = Rseg; this.outlets = outlets;
    const A = new Float64Array(n * n);
    const dirichlet = new Int32Array(n).fill(-1);
    outlets.forEach((o, k) => { if (!(o.R > 0)) dirichlet[o.node] = k; });
    tree.segments.forEach((s, i) => {
      const g = 1 / Rseg[i];
      if (dirichlet[s.a] < 0) { A[s.a * n + s.a] += g; A[s.a * n + s.b] -= g; }
      if (dirichlet[s.b] < 0) { A[s.b * n + s.b] += g; A[s.b * n + s.a] -= g; }
    });
    outlets.forEach((o) => { if (o.R > 0 && dirichlet[o.node] < 0) A[o.node * n + o.node] += 1 / o.R; });
    for (let i = 0; i < n; i++) if (dirichlet[i] >= 0) A[i * n + i] = 1;
    // nodes touched by nothing: pin them so the matrix stays regular
    for (let i = 0; i < n; i++) if (A[i * n + i] === 0) A[i * n + i] = 1;
    const lu = new LU(A, n);
    const b = new Float64Array(n);
    if (dirichlet[tree.inlet] < 0) b[tree.inlet] = 1;
    this.pQ = lu.solve(b);
    this.pP = outlets.map((o, k) => {
      const r = new Float64Array(n);
      if (dirichlet[o.node] === k) r[o.node] = 1;
      else if (o.R > 0 && dirichlet[o.node] < 0) r[o.node] = 1 / o.R;
      return lu.solve(r);
    });
  }
  pressures(Q: number, P: ArrayLike<number>): Float64Array {
    const p = new Float64Array(this.n);
    for (let i = 0; i < this.n; i++) p[i] = this.pQ[i] * Q;
    for (let k = 0; k < this.pP.length; k++) { const c = P[k]; if (c === 0) continue; const v = this.pP[k]; for (let i = 0; i < this.n; i++) p[i] += v[i] * c; }
    return p;
  }
  segmentFlows(p: ArrayLike<number>): Float64Array {
    return Float64Array.from(this.tree.segments, (s, i) => (p[s.a] - p[s.b]) / this.Rseg[i]);
  }
  /** Flow leaving the network through each outlet, for node pressures p. */
  outletFlows(p: ArrayLike<number>, Q: number, P: ArrayLike<number>): Float64Array {
    let net: Float64Array | undefined;
    return Float64Array.from(this.outlets, (o, k) => {
      if (o.R > 0) return (p[o.node] - P[k]) / o.R;
      if (!net) {
        net = new Float64Array(this.n);
        this.tree.segments.forEach((s, i) => { const f = (p[s.a] - p[s.b]) / this.Rseg[i]; net![s.a] -= f; net![s.b] += f; });
        net[this.tree.inlet] += Q;
        // other (resistive) outlets on the same node take their share first
        this.outlets.forEach((o2, k2) => { if (o2.R > 0) net![o2.node] -= (p[o2.node] - P[k2]) / o2.R; });
      }
      return net[o.node];
    });
  }
}

export function steady(inp: { tree: Tree; viscosity: number; inflow: number; outlets: { node: number; resistance?: number; pressure?: number }[] }, stenoses: Stenosis[] = []) {
  const Rseg = segmentResistances(inp.tree, inp.viscosity, stenoses);
  const net = new Network(inp.tree, Rseg, inp.outlets.map((o) => ({ node: o.node, R: o.resistance ?? 0 })));
  const P = inp.outlets.map((o) => o.pressure ?? 0);
  const p = net.pressures(inp.inflow, P);
  return { pressure: Array.from(p), flow: Array.from(net.segmentFlows(p)), outletFlow: Array.from(net.outletFlows(p, inp.inflow, P)) };
}

/** Cyclic Jacobi eigen-decomposition of a symmetric matrix. Returns eigenvalues and column eigenvectors. */
function jacobiEigen(Ain: Float64Array, n: number): { w: Float64Array; V: Float64Array } {
  const A = Float64Array.from(Ain), V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0, diag = 0;
    for (let i = 0; i < n; i++) { diag += A[i * n + i] * A[i * n + i]; for (let j = i + 1; j < n; j++) off += A[i * n + j] * A[i * n + j]; }
    if (off <= 1e-30 * (diag + off) || off === 0) break;
    for (let p = 0; p < n - 1; p++) for (let q = p + 1; q < n; q++) {
      const apq = A[p * n + q];
      if (apq === 0) continue;
      const theta = (A[q * n + q] - A[p * n + p]) / (2 * apq);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const akp = A[k * n + p], akq = A[k * n + q]; A[k * n + p] = c * akp - s * akq; A[k * n + q] = s * akp + c * akq; }
      for (let k = 0; k < n; k++) { const apk = A[p * n + k], aqk = A[q * n + k]; A[p * n + k] = c * apk - s * aqk; A[q * n + k] = s * apk + c * aqk; }
      for (let k = 0; k < n; k++) { const vkp = V[k * n + p], vkq = V[k * n + q]; V[k * n + p] = c * vkp - s * vkq; V[k * n + q] = s * vkp + c * vkq; }
    }
  }
  return { w: Float64Array.from({ length: n }, (_, i) => A[i * n + i]), V };
}

export interface WkOutlet { node: number; Rp?: number; C?: number; Rd?: number; pressure?: number }
export interface PulsatileInput { tree: Tree; viscosity: number; period: number; inflow: number[]; outlets: WkOutlet[]; samples?: number }

/** Exact periodic solution of the rigid network with Windkessel outlets and piecewise-linear inflow.
 *  The state (the Windkessel capacitor pressures) obeys a linear ODE with a symmetrisable matrix;
 *  it is diagonalised and each mode is integrated in closed form between inflow breakpoints. */
export class Pulsatile {
  net: Network; T: number; Qs: number[]; outlets: WkOutlet[];
  dyn: number[] = []; // outlet indices with a capacitor state
  w!: Float64Array; V!: Float64Array; alpha!: Float64Array; gamma!: Float64Array; y0!: Float64Array;
  Pext: Float64Array; // external pressure per outlet (static ones fixed, dynamic ones filled per time)
  sqrtC!: Float64Array;
  Rtot: number[];
  constructor(inp: PulsatileInput, opts: { stenoses?: Stenosis[]; inflowScale?: number; heartRateScale?: number; distalResistanceScale?: number } = {}) {
    const Rseg = segmentResistances(inp.tree, inp.viscosity, opts.stenoses ?? []);
    this.T = inp.period / (opts.heartRateScale ?? 1);
    this.Qs = inp.inflow.map((q) => q * (opts.inflowScale ?? 1));
    this.outlets = inp.outlets.map((o) => ({ node: o.node, Rp: o.Rp ?? 0, C: o.C ?? 0, Rd: (o.Rd ?? 0) * (opts.distalResistanceScale ?? 1), pressure: o.pressure ?? 0 }));
    const os = this.outlets;
    const bcs: OutletBC[] = os.map((o, k) => {
      if (o.C! > 0 && o.Rd! > 0) { this.dyn.push(k); return { node: o.node, R: o.Rp! }; }
      return { node: o.node, R: o.Rp! + o.Rd! };
    });
    this.Rtot = os.map((o) => o.Rp! + o.Rd!);
    const net = this.net = new Network(inp.tree, Rseg, bcs);
    const m = this.dyn.length, K = os.length;
    this.Pext = Float64Array.from(os, (o) => o.pressure!);
    // outlet-flow response: q = aQ * Q + B * Pext
    const zero = new Float64Array(K);
    const aQ = net.outletFlows(net.pQ, 1, zero);
    const B: Float64Array[] = []; // B[l][k] = dq_k / dP_l
    for (let l = 0; l < K; l++) { const e = new Float64Array(K); e[l] = 1; B.push(net.outletFlows(net.pP[l], 0, e)); }
    this.aQ = aQ; this.B = B;
    if (m === 0) return;
    const S = new Float64Array(m * m);
    this.sqrtC = Float64Array.from(this.dyn, (k) => Math.sqrt(os[k].C!));
    const c = new Float64Array(m);
    const isDyn = new Uint8Array(K); this.dyn.forEach((k) => isDyn[k] = 1);
    for (let i = 0; i < m; i++) {
      const k = this.dyn[i];
      for (let j = 0; j < m; j++) { const l = this.dyn[j]; S[i * m + j] = 0.5 * (B[l][k] + B[k][l]) / (this.sqrtC[i] * this.sqrtC[j]); }
      S[i * m + i] -= 1 / (os[k].Rd! * os[k].C!);
      c[i] = os[k].pressure! / os[k].Rd!;
      for (let l = 0; l < K; l++) if (!isDyn[l]) c[i] += B[l][k] * os[l].pressure!;
    }
    const { w, V } = jacobiEigen(S, m);
    this.w = w; this.V = V;
    this.alpha = new Float64Array(m); this.gamma = new Float64Array(m);
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) {
      this.alpha[j] += V[i * m + j] * aQ[this.dyn[i]] / this.sqrtC[i];
      this.gamma[j] += V[i * m + j] * c[i] / this.sqrtC[i];
    }
    // periodic start: y(T) = E y(0) + g
    const g = new Float64Array(m);
    const N = this.Qs.length;
    for (let i = 0; i < N; i++) this.step(g, i * this.T / N, (i + 1) * this.T / N);
    this.y0 = new Float64Array(m);
    for (let j = 0; j < m; j++) this.y0[j] = g[j] / -Math.expm1(w[j] * this.T);
  }
  aQ!: Float64Array; B!: Float64Array[];
  Q(t: number): number {
    const N = this.Qs.length;
    let u = (t / this.T) * N; u -= Math.floor(u / N) * N;
    const i = Math.min(Math.floor(u), N - 1), f = u - i;
    return this.Qs[i] * (1 - f) + this.Qs[(i + 1) % N] * f;
  }
  /** Advance the modal state from t0 to t1, which must lie within one linear piece of the inflow. */
  private step(y: Float64Array, t0: number, t1: number) {
    const h = t1 - t0;
    if (!(h > 0)) return;
    // evaluate the inflow just inside the piece so that a wrap at t = T does not jump
    const eps = h * 1e-9;
    const Qa = this.Q(t0 + eps), Qb = this.Q(t1 - eps);
    const Q0 = Qa - (Qb - Qa) * eps / (h - 2 * eps), Q1 = Qb + (Qb - Qa) * eps / (h - 2 * eps);
    for (let j = 0; j < y.length; j++) {
      const x = this.w[j] * h;
      let e: number, p1: number, p2: number;
      if (Math.abs(x) < 1e-3) { e = Math.exp(x); p1 = 1 + x / 2 + x * x / 6 + x * x * x / 24; p2 = 0.5 + x / 6 + x * x / 24 + x * x * x / 120; }
      else { const em1 = Math.expm1(x); e = em1 + 1; p1 = em1 / x; p2 = (em1 - x) / (x * x); }
      const f0 = this.alpha[j] * Q0 + this.gamma[j], s = this.alpha[j] * (Q1 - Q0) / h;
      y[j] = e * y[j] + f0 * p1 * h + s * p2 * h * h;
    }
  }
  /** Inlet pressure and outlet flows at the given sorted times within [0, T]. */
  sample(times: number[]): { inletPressure: number[]; outletFlow: number[][] } {
    const m = this.dyn.length, K = this.outlets.length, N = this.Qs.length;
    const inletPressure: number[] = [], outletFlow: number[][] = this.outlets.map(() => []);
    const y = m ? Float64Array.from(this.y0) : new Float64Array(0);
    let t = 0, nextBreak = 1;
    const P = Float64Array.from(this.Pext);
    const inlet = this.net.tree.inlet;
    for (const tt of times) {
      while (nextBreak <= N && nextBreak * this.T / N <= tt) { const tb = nextBreak * this.T / N; this.step(y, t, tb); t = tb; nextBreak++; }
      if (tt > t) { this.step(y, t, tt); t = tt; }
      for (let i = 0; i < m; i++) { let z = 0; for (let j = 0; j < m; j++) z += this.V[i * m + j] * y[j]; P[this.dyn[i]] = z / this.sqrtC[i]; }
      const Q = this.Q(tt);
      let pin = this.net.pQ[inlet] * Q;
      for (let k = 0; k < K; k++) pin += this.net.pP[k][inlet] * P[k];
      inletPressure.push(pin);
      for (let k = 0; k < K; k++) { let q = this.aQ[k] * Q; for (let l = 0; l < K; l++) q += this.B[l][k] * P[l]; outletFlow[k].push(q); }
    }
    return { inletPressure, outletFlow };
  }
}

export function pulsatile(inp: PulsatileInput) {
  const sol = new Pulsatile(inp);
  const n = Math.max(1, Math.floor(inp.samples ?? 100));
  const t = Array.from({ length: n }, (_, i) => i * sol.T / n);
  return { t, ...sol.sample(t) };
}

export interface Scenario { name: string; inflowScale?: number; heartRateScale?: number; distalResistanceScale?: number; stenoses?: Stenosis[] }

export function scenarios(inp: PulsatileInput & { scenarios: Scenario[] }) {
  return {
    scenarios: inp.scenarios.map((sc) => {
      const sol = new Pulsatile(inp, sc);
      const N = sol.Qs.length, M = 4000;
      const set = new Set<number>();
      for (let i = 0; i < N; i++) set.add(i * sol.T / N);
      for (let i = 0; i < M; i++) set.add(i * sol.T / M);
      const times = [...set].sort((a, b) => a - b);
      const s = sol.sample(times);
      // time means are exact: the mean state of a linear system is its steady state under the mean inflow
      const Qmean = sol.Qs.reduce((a, b) => a + b, 0) / N;
      const Rseg = sol.net.Rseg;
      const stNet = new Network(inp.tree, Rseg, sol.outlets.map((o, k) => ({ node: o.node, R: sol.Rtot[k] })));
      const Pd = sol.outlets.map((o) => o.pressure!);
      const pm = stNet.pressures(Qmean, Pd);
      return {
        name: sc.name,
        meanInletPressure: pm[inp.tree.inlet],
        systolicInletPressure: Math.max(...s.inletPressure),
        diastolicInletPressure: Math.min(...s.inletPressure),
        meanOutletFlow: Array.from(stNet.outletFlows(pm, Qmean, Pd)),
      };
    }),
  };
}
