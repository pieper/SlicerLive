// Reduced-order network solvers: steady resistance network, pulsatile Windkessel (exact
// piecewise-linear integration of the linear ODE over one period), and stenosis scenarios.
import { expm, luFactor, luSolve, matpow } from "./linalg.ts";

export interface Segment { a: number; b: number; radius: number; length: number; }
export interface Tree { nodes: number[][]; segments: Segment[]; inlet: number; outlets: number[]; }
export interface SteadyOutlet { node: number; resistance: number; pressure: number; }
export interface WkOutlet { node: number; Rp: number; C: number; Rd: number; pressure: number; }

/** Poiseuille resistance 8 mu L / (pi r^4), Pa s / mm^3 with mu in Pa s and L, r in mm. */
export function poiseuille(mu: number, length: number, radius: number): number {
  return (8 * mu * length) / (Math.PI * radius ** 4);
}

/** Steady pressures and flows. Outlets with zero resistance are fixed-pressure nodes. */
export function steadySolve(tree: Tree, mu: number, Q: number, outlets: SteadyOutlet[]) {
  const N = tree.nodes.length;
  const G = new Float64Array(N * N);
  const rhs = new Float64Array(N);
  const R = tree.segments.map((s) => poiseuille(mu, s.length, s.radius));
  tree.segments.forEach((s, i) => {
    const g = 1 / R[i];
    G[s.a * N + s.a] += g; G[s.b * N + s.b] += g;
    G[s.a * N + s.b] -= g; G[s.b * N + s.a] -= g;
  });
  const fixed = new Map<number, number>();
  for (const o of outlets) {
    if (o.resistance > 0) {
      const g = 1 / o.resistance;
      G[o.node * N + o.node] += g;
      rhs[o.node] += g * o.pressure;
    } else fixed.set(o.node, o.pressure);
  }
  rhs[tree.inlet] += Q;
  for (const [n, p] of fixed) {
    for (let j = 0; j < N; j++) G[n * N + j] = 0;
    G[n * N + n] = 1; rhs[n] = p;
  }
  const P = luSolve(luFactor(G, N), rhs);
  const flow = tree.segments.map((s, i) => (P[s.a] - P[s.b]) / R[i]);
  return { pressure: Array.from(P), flow };
}

/** Insert nodes so that each stenosed segment becomes a chain of sub-segments with reduced radius. */
export function applyStenoses(tree: Tree, stenoses: { segment: number; lengthFraction: number; diameterReduction: number }[]): Tree {
  const nodes = tree.nodes.map((p) => p.slice());
  const groups = new Map<number, { lo: number; hi: number; factor: number }[]>();
  for (const st of stenoses ?? []) {
    const f = Math.min(1, Math.max(0, st.lengthFraction ?? 0));
    const lo = 0.5 - f / 2, hi = 0.5 + f / 2;
    const list = groups.get(st.segment) ?? [];
    list.push({ lo, hi, factor: 1 - (st.diameterReduction ?? 0) });
    groups.set(st.segment, list);
  }
  const segments: Segment[] = [];
  tree.segments.forEach((sg, s) => {
    const list = groups.get(s);
    if (!list) { segments.push({ ...sg }); return; }
    const bp = new Set<number>([0, 1]);
    for (const x of list) { bp.add(x.lo); bp.add(x.hi); }
    const ts = [...bp].sort((x, y) => x - y);
    const A = tree.nodes[sg.a], B = tree.nodes[sg.b];
    let prev = sg.a;
    for (let i = 0; i + 1 < ts.length; i++) {
      const ta = ts[i], tb = ts[i + 1], tm = (ta + tb) / 2;
      let factor = 1;
      for (const x of list) if (tm >= x.lo && tm <= x.hi) factor = Math.min(factor, x.factor);
      let next: number;
      if (i + 2 === ts.length) next = sg.b;
      else {
        next = nodes.length;
        nodes.push([0, 1, 2].map((k) => A[k] + tb * (B[k] - A[k])));
      }
      segments.push({ a: prev, b: next, radius: sg.radius * factor, length: (tb - ta) * sg.length });
      prev = next;
    }
  });
  return { ...tree, nodes, segments };
}

function lcm(a: number, b: number): number {
  const g = (x: number, y: number): number => (y ? g(y, x % y) : x);
  return (a / g(a, b)) * b;
}

/**
 * Periodic steady state of the tree with three-element Windkessel outlets.
 * State: outlet compliance pressures Pc_k. Tree pressures are an exact linear function of
 * (Q, Pc) through the inverse of the tree conductance matrix (Windkessel proximal resistances
 * included), so dPc/dt is linear. Each grid cell is integrated exactly with the matrix
 * exponential of the augmented system [Pc, Q, dQ/dt, 1] for piecewise-linear inflow.
 */
export function pulsatileSolve(tree: Tree, mu: number, period: number, inflow: number[], outlets: WkOutlet[], nOut: number) {
  const N = tree.nodes.length, K = outlets.length;
  const G = new Float64Array(N * N);
  for (const s of tree.segments) {
    const g = 1 / poiseuille(mu, s.length, s.radius);
    G[s.a * N + s.a] += g; G[s.b * N + s.b] += g;
    G[s.a * N + s.b] -= g; G[s.b * N + s.a] -= g;
  }
  const gp = outlets.map((o) => 1 / o.Rp);
  outlets.forEach((o, k) => { G[o.node * N + o.node] += gp[k]; });
  const lu = luFactor(G, N);
  const e = (i: number) => { const v = new Float64Array(N); v[i] = 1; return v; };
  const zIn = luSolve(lu, e(tree.inlet));
  const zOut = outlets.map((o) => luSolve(lu, e(o.node)));
  const Zii = zIn[tree.inlet];
  const Zio = outlets.map((_, j) => zOut[j][tree.inlet]);
  const Zoi = outlets.map((o) => zIn[o.node]);
  const Zoo = outlets.map((o, k) => outlets.map((_, j) => zOut[j][o.node]));
  // dPc/dt = A Pc + b1 Q + b0
  const S = K + 3;
  const Mx = new Float64Array(S * S);
  outlets.forEach((o, k) => {
    const C = Math.max(o.C, 1e-9), inv = 1 / C;
    for (let j = 0; j < K; j++) Mx[k * S + j] = inv * gp[k] * Zoo[k][j] * gp[j] - (k === j ? inv * (gp[k] + 1 / o.Rd) : 0);
    Mx[k * S + K] = inv * gp[k] * Zoi[k];
    Mx[k * S + K + 2] = inv * (o.pressure / o.Rd);
  });
  Mx[K * S + K + 1] = 1; // dQ = m
  const nIn = inflow.length;
  const L = lcm(nIn, nOut);
  const Mgrid = L * Math.max(1, Math.ceil(4000 / L));
  const h = period / Mgrid;
  const Phi = expm(Mx.map((v) => v * h), S);
  const xx = new Float64Array(K * K), xq = new Float64Array(K), xm = new Float64Array(K), xo = new Float64Array(K);
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < K; j++) xx[i * K + j] = Phi[i * S + j];
    xq[i] = Phi[i * S + K]; xm[i] = Phi[i * S + K + 1]; xo[i] = Phi[i * S + K + 2];
  }
  // Q and slope at each grid point
  const Qg = new Float64Array(Mgrid + 1);
  for (let n = 0; n <= Mgrid; n++) {
    const pos = n * nIn, i0 = Math.floor(pos / Mgrid), f = (pos - i0 * Mgrid) / Mgrid;
    Qg[n] = inflow[i0 % nIn] * (1 - f) + inflow[(i0 + 1) % nIn] * f;
  }
  const mg = (n: number) => (Qg[n + 1] - Qg[n]) / h;
  // affine period map: x_M = P x_0 + D
  let D = new Float64Array(K);
  for (let n = 0; n < Mgrid; n++) {
    const nx = new Float64Array(K);
    for (let i = 0; i < K; i++) {
      let s = xq[i] * Qg[n] + xm[i] * mg(n) + xo[i];
      for (let j = 0; j < K; j++) s += xx[i * K + j] * D[j];
      nx[i] = s;
    }
    D = nx;
  }
  const P = matpow(xx, K, Mgrid);
  const IminusP = new Float64Array(K * K);
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) IminusP[i * K + j] = (i === j ? 1 : 0) - P[i * K + j];
  let x = luSolve(luFactor(IminusP, K), D);
  // one period, recording outputs
  const fineIn = new Float64Array(Mgrid), fineFlow: Float64Array[] = outlets.map(() => new Float64Array(Mgrid));
  for (let n = 0; n < Mgrid; n++) {
    const q = Qg[n];
    let pin = Zii * q;
    for (let j = 0; j < K; j++) pin += Zio[j] * gp[j] * x[j];
    fineIn[n] = pin;
    for (let k = 0; k < K; k++) {
      let pn = Zoi[k] * q;
      for (let j = 0; j < K; j++) pn += Zoo[k][j] * gp[j] * x[j];
      fineFlow[k][n] = gp[k] * (pn - x[k]);
    }
    const nxt = new Float64Array(K);
    for (let i = 0; i < K; i++) {
      let s = xq[i] * q + xm[i] * mg(n) + xo[i];
      for (let j = 0; j < K; j++) s += xx[i * K + j] * x[j];
      nxt[i] = s;
    }
    x = nxt;
  }
  const stride = Mgrid / nOut;
  const t = Array.from({ length: nOut }, (_, j) => (j * period) / nOut);
  const inletPressure = Array.from({ length: nOut }, (_, j) => fineIn[j * stride]);
  const outletFlow = fineFlow.map((ff) => Array.from({ length: nOut }, (_, j) => ff[j * stride]));
  return { t, inletPressure, outletFlow, fineInletPressure: fineIn, fineOutletFlow: fineFlow };
}

export function summarise(fineIn: Float64Array, fineFlow: Float64Array[]) {
  let sum = 0, mx = -Infinity, mn = Infinity;
  for (const v of fineIn) { sum += v; if (v > mx) mx = v; if (v < mn) mn = v; }
  return {
    meanInletPressure: sum / fineIn.length,
    systolicInletPressure: mx,
    diastolicInletPressure: mn,
    meanOutletFlow: fineFlow.map((f) => f.reduce((a, b) => a + b, 0) / f.length),
  };
}

export function scenarioRun(base: any, sc: any) {
  const tree0: Tree = base.tree;
  const tree = applyStenoses(tree0, sc.stenoses ?? []);
  const hr = sc.heartRateScale ?? 1, inS = sc.inflowScale ?? 1, dS = sc.distalResistanceScale ?? 1;
  const T = base.period / hr;
  const inflow = (base.inflow as number[]).map((q) => q * inS);
  const outlets: WkOutlet[] = (base.outlets as WkOutlet[]).map((o) => ({ ...o, Rd: o.Rd * dS }));
  const r = pulsatileSolve(tree, base.viscosity, T, inflow, outlets, base.samples ?? 256);
  return summarise(r.fineInletPressure, r.fineOutletFlow);
}

