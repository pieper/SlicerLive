// Tetrahedral co-rotational FEM soft tissue on WebGPU compute shaders (float32). The port of sim.py.
//
//   deno run -A --unstable-webgpu run.ts <static|modal|stretch|dynamic|label> <in.json> <out.json>
//
// All solver work is WGSL: element forces (one kernel for T4 and T10, driven by shape-gradient
// tables), the per-node gather + time integration + ground contact, and the conjugate-gradient
// iteration (matrix-free stiffness product, dot products and scalars all stay on the GPU; JavaScript
// reads six floats per batch to decide when to stop). JavaScript builds the mesh and reads results.
//
// State is the displacement u = x - X so small strains survive float32. Material: co-rotational
// energy mu |S - I|^2 + lam/2 tr(S - I)^2, F = R S, with S - I from a Newton square root of F^T F
// written in the displacement gradient (no cancellation).
import { initDevice } from "../../../../../../render/device.ts";
import { adjacency, diagStiffness, elementTables, fitFrequency, gridMesh, lame, lumpedMass, type Mesh, stableSubsteps, type Tables, voxelMesh } from "./fem.ts";

const SQRT_ITERS = 5;
const PARAMS = /* wgsl */ `
struct Params { g: vec4f, dt: f32, ground: f32, mu: f32, lam: f32, N: u32, E: u32, useGround: u32, tip: u32, dir: vec4f };
`;

/** Element forces from a displacement field. LINEAR=1 is the small-strain stiffness product. */
const elemWGSL = (nn: number, nq: number, linear: number) => /* wgsl */ `${PARAMS}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> src: array<vec4f>;
@group(0) @binding(2) var<storage, read> elems: array<u32>;
@group(0) @binding(3) var<storage, read> G: array<vec4f>;
@group(0) @binding(4) var<storage, read> W: array<f32>;
@group(0) @binding(5) var<storage, read_write> ef: array<vec4f>;
const NN = ${nn}u; const NQ = ${nq}u;
fn inv3(m: mat3x3f) -> mat3x3f {
  let a = cross(m[1], m[2]); let b = cross(m[2], m[0]); let c = cross(m[0], m[1]);
  return transpose(mat3x3f(a, b, c)) * (1.0 / dot(m[0], a));
}
fn stress(H: mat3x3f) -> mat3x3f {
  let I = mat3x3f(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0);
  let Ht = transpose(H);
  ${linear ? `return (H + Ht) * P.mu + I * (P.lam * (H[0][0] + H[1][1] + H[2][2]));` : `
  let C = H + Ht + Ht * H;            // F^T F - I
  var D = C * 0.5;                    // S - I, first Newton iterate
  for (var i = 0; i < ${SQRT_ITERS}; i++) { D = (D + inv3(I + D) * (C - D)) * 0.5; }
  D = (D + transpose(D)) * 0.5;
  let R = (I + H) * inv3(I + D);
  return R * (D * (2.0 * P.mu) + I * (P.lam * (D[0][0] + D[1][1] + D[2][2])));`}
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let e = gid.x;
  if (e >= P.E) { return; }
  var acc: array<vec3f, ${nn}>;
  var un: array<vec3f, ${nn}>;
  for (var a = 0u; a < NN; a++) { acc[a] = vec3f(0.0); un[a] = src[elems[e * NN + a]].xyz; }
  for (var q = 0u; q < NQ; q++) {
    let o = (e * NQ + q) * NN;
    var H = mat3x3f(vec3f(0.0), vec3f(0.0), vec3f(0.0));
    for (var a = 0u; a < NN; a++) { let g = G[o + a].xyz; H += mat3x3f(un[a] * g.x, un[a] * g.y, un[a] * g.z); }
    let S = stress(H) * W[e * NQ + q];
    for (var a = 0u; a < NN; a++) { acc[a] -= S * G[o + a].xyz; }
  }
  for (var a = 0u; a < NN; a++) { ef[e * NN + a] = vec4f(acc[a], 0.0); }
}`;

const GATHER = /* wgsl */ `
  var s = vec3f(0.0);
  for (var k = start[i]; k < start[i + 1u]; k++) { s += ef[adj[k]].xyz; }`;
const maskFn = /* wgsl */ `
fn masked(v: vec3f, m: u32) -> vec3f {
  return vec3f(select(v.x, 0.0, (m & 1u) != 0u), select(v.y, 0.0, (m & 2u) != 0u), select(v.z, 0.0, (m & 4u) != 0u));
}`;

/** Node: gather element forces, semi-implicit Euler with mass-proportional damping, clamp, ground. */
const integrateWGSL = /* wgsl */ `${PARAMS}${maskFn}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> start: array<u32>;
@group(0) @binding(2) var<storage, read> adj: array<u32>;
@group(0) @binding(3) var<storage, read> ef: array<vec4f>;
@group(0) @binding(4) var<storage, read> X: array<vec4f>;      // xyz, 1/mass
@group(0) @binding(5) var<storage, read> fix: array<u32>;
@group(0) @binding(6) var<storage, read_write> u: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> v: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= P.N) { return; }
  ${GATHER}
  var vi = (v[i].xyz + P.dt * (s * X[i].w + P.g.xyz)) / (1.0 + P.g.w * P.dt);
  vi = masked(vi, fix[i]);
  var ui = u[i].xyz + P.dt * vi;
  if (P.useGround != 0u && X[i].z + ui.z < P.ground) {    // rigid frictionless plane
    ui.z = P.ground - X[i].z;
    vi.z = max(vi.z, 0.0);
  }
  u[i] = vec4f(ui, 0.0);
  v[i] = vec4f(vi, 0.0);
}`;

/** Node: out = sum of element forces (mode 0), or the masked stiffness product -sum (mode 1). */
const gatherWGSL = (mode: number) => /* wgsl */ `${PARAMS}${maskFn}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> start: array<u32>;
@group(0) @binding(2) var<storage, read> adj: array<u32>;
@group(0) @binding(3) var<storage, read> ef: array<vec4f>;
@group(0) @binding(4) var<storage, read> fix: array<u32>;
@group(0) @binding(5) var<storage, read_write> out: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= P.N) { return; }
  ${GATHER}
  out[i] = vec4f(masked(${mode ? "-s, fix[i]" : "s, fix[i] & 0u"}), 0.0);
}`;

// Conjugate gradients. scal = [rz, alpha, beta, pAp, -, -]; part = one partial sum per 64 nodes.
/** kind 0: p.Ap; kind 1: r.(dinv r). */
const dotWGSL = (kind: number) => /* wgsl */ `${PARAMS}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> a: array<vec4f>;
@group(0) @binding(2) var<storage, read> b: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> part: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let c = gid.x;
  if (c * 64u >= P.N) { return; }
  var s = 0.0;
  for (var i = c * 64u; i < min(P.N, (c + 1u) * 64u); i++) { s += dot(a[i].xyz, ${kind ? "a[i].xyz * b[i].xyz" : "b[i].xyz"}); }
  part[c] = s;
}`;
/** kind 0: alpha = rz / pAp; kind 1: beta = rz' / rz, rz = rz'. */
const scalarWGSL = (kind: number) => /* wgsl */ `${PARAMS}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> part: array<f32>;
@group(0) @binding(2) var<storage, read_write> scal: array<f32>;
@compute @workgroup_size(1)
fn main() {
  var s = 0.0;
  for (var c = 0u; c * 64u < P.N; c++) { s += part[c]; }
  ${kind ? `scal[2] = select(0.0, s / scal[0], scal[0] > 0.0); scal[0] = s;`
    : `scal[3] = s; scal[1] = select(0.0, scal[0] / s, s > 0.0);`}
}`;
/** x += alpha p; r -= alpha Ap. */
const updXRWGSL = /* wgsl */ `${PARAMS}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> scal: array<f32>;
@group(0) @binding(2) var<storage, read> p: array<vec4f>;
@group(0) @binding(3) var<storage, read> Ap: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> x: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> r: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= P.N) { return; }
  x[i] = x[i] + scal[1] * p[i];
  r[i] = r[i] - scal[1] * Ap[i];
}`;
/** p = dinv r + beta p. */
const updPWGSL = /* wgsl */ `${PARAMS}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> scal: array<f32>;
@group(0) @binding(2) var<storage, read> r: array<vec4f>;
@group(0) @binding(3) var<storage, read> dinv: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> p: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= P.N) { return; }
  p[i] = dinv[i] * r[i] + scal[2] * p[i];
}`;
/** Append the tip displacement along dir to the history (one invocation). */
const recordWGSL = /* wgsl */ `${PARAMS}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> u: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> hist: array<f32>;
@group(0) @binding(3) var<storage, read_write> count: array<u32>;
@compute @workgroup_size(1)
fn main() {
  let n = count[0];
  if (n < arrayLength(&hist)) { hist[n] = dot(u[P.tip].xyz, P.dir.xyz); count[0] = n + 1u; }
}`;

interface Kernel { pipeline: GPUComputePipeline; bind: GPUBindGroup; groups: number }
const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;

class Body {
  device: GPUDevice;
  mesh: Mesh; tab: Tables; N: number; E: number;
  mu: number; lam: number; mass: Float64Array;
  fixmask: Uint32Array;
  buf: Record<string, GPUBuffer> = {};
  params = new ArrayBuffer(64);
  cgIters = 0;
  private kernels = new Map<string, Kernel>();

  constructor(device: GPUDevice, mesh: Mesh, E: number, nu: number, rho: number) {
    this.device = device; this.mesh = mesh; this.N = mesh.N; this.E = mesh.E;
    [this.mu, this.lam] = lame(E, nu);
    this.tab = elementTables(mesh);
    this.mass = lumpedMass(mesh, this.tab.vol, rho);
    this.fixmask = new Uint32Array(this.N);
    const { nn } = mesh, { nq, G, W } = this.tab;
    const G4 = new Float32Array(this.E * nq * nn * 4);
    for (let q = 0, n = this.E * nq * nn; q < n; q++) { G4[4 * q] = G[3 * q]; G4[4 * q + 1] = G[3 * q + 1]; G4[4 * q + 2] = G[3 * q + 2]; }
    const X4 = new Float32Array(this.N * 4);
    for (let i = 0; i < this.N; i++) { X4[4 * i] = mesh.X[3 * i]; X4[4 * i + 1] = mesh.X[3 * i + 1]; X4[4 * i + 2] = mesh.X[3 * i + 2]; X4[4 * i + 3] = 1 / this.mass[i]; }
    const { start, adj } = adjacency(mesh);
    this.make("elems", mesh.elems); this.make("G", G4); this.make("W", new Float32Array(W)); this.make("X", X4);
    this.make("start", start); this.make("adj", adj);
    this.make("ef", this.E * nn * 16);
    for (const n of ["u", "v", "x", "r", "p", "Ap", "dinv", "fb"]) this.make(n, this.N * 16);
    this.make("fix", this.N * 4);
    this.make("part", Math.ceil(this.N / 64) * 4); this.make("scal", 32);
    this.buf.params = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.setParams({});
  }

  make(name: string, data: number | Float32Array | Uint32Array): GPUBuffer {
    const size = Math.max(16, typeof data === "number" ? data : data.byteLength);
    const b = this.device.createBuffer({ size, usage: S });
    if (typeof data !== "number") this.device.queue.writeBuffer(b, 0, data as BufferSource);
    return this.buf[name] = b;
  }
  write(name: string, data: Float32Array | Uint32Array) { this.device.queue.writeBuffer(this.buf[name], 0, data as BufferSource); }
  /** Node vector (N x 3, doubles) to a vec4f buffer. */
  writeVec(name: string, v: Float64Array) {
    const a = new Float32Array(this.N * 4);
    for (let i = 0; i < this.N; i++) { a[4 * i] = v[3 * i]; a[4 * i + 1] = v[3 * i + 1]; a[4 * i + 2] = v[3 * i + 2]; }
    this.write(name, a);
  }
  async read(name: string, bytes?: number): Promise<ArrayBuffer> {
    const src = this.buf[name], size = bytes ?? src.size;
    const rb = this.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(src, 0, rb, 0, size);
    this.device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = rb.getMappedRange().slice(0);
    rb.unmap(); rb.destroy();
    return out;
  }
  async readVec(name: string): Promise<Float64Array> {
    const a = new Float32Array(await this.read(name)), v = new Float64Array(this.N * 3);
    for (let i = 0; i < this.N; i++) { v[3 * i] = a[4 * i]; v[3 * i + 1] = a[4 * i + 1]; v[3 * i + 2] = a[4 * i + 2]; }
    return v;
  }

  setParams(o: { g?: number[]; damp?: number; dt?: number; ground?: number; tip?: number; dir?: number[] }) {
    const f = new Float32Array(this.params), u = new Uint32Array(this.params);
    if (o.g) f.set(o.g, 0);
    if (o.damp !== undefined) f[3] = o.damp;
    if (o.dt !== undefined) f[4] = o.dt;
    if (o.ground !== undefined) { f[5] = o.ground; u[10] = 1; }
    f[6] = this.mu; f[7] = this.lam; u[8] = this.N; u[9] = this.E;
    if (o.tip !== undefined) u[11] = o.tip;
    if (o.dir) f.set(o.dir, 12);
    this.device.queue.writeBuffer(this.buf.params, 0, this.params);
  }

  /** A compute pipeline with its buffers bound in order after the params uniform. */
  kernel(key: string, code: string, buffers: string[], count: number): Kernel {
    let k = this.kernels.get(key);
    if (!k) {
      const pipeline = this.device.createComputePipeline({ layout: "auto", compute: { module: this.device.createShaderModule({ code }), entryPoint: "main" } });
      const entries = [{ binding: 0, resource: { buffer: this.buf.params } }, ...buffers.map((b, i) => ({ binding: i + 1, resource: { buffer: this.buf[b] } }))];
      k = { pipeline, bind: this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }), groups: Math.ceil(count / 64) };
      this.kernels.set(key, k);
    }
    return k;
  }
  kElem(src: string, linear: number): Kernel {
    return this.kernel(`elem:${src}:${linear}`, elemWGSL(this.mesh.nn, this.tab.nq, linear), [src, "elems", "G", "W", "ef"], this.E);
  }

  run(pass: GPUComputePassEncoder, k: Kernel) { pass.setPipeline(k.pipeline); pass.setBindGroup(0, k.bind); pass.dispatchWorkgroups(k.groups); }
  submit(kernels: Kernel[], repeat = 1) {
    const enc = this.device.createCommandEncoder(), pass = enc.beginComputePass();
    for (let n = 0; n < repeat; n++) for (const k of kernels) this.run(pass, k);
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  /** f_int(u) per node, unmasked (N x 3), from the displacement in buffer `src`. */
  async internalForce(src: string, linear: number): Promise<Float64Array> {
    this.submit([this.kElem(src, linear), this.kernel("gather0", gatherWGSL(0), ["start", "adj", "ef", "fix", "fb"], this.N)]);
    return await this.readVec("fb");
  }

  /** Equilibrium f_ext + f_int(u) = 0 with fixed dofs held at u0: residual on the GPU (linear or
   *  co-rotational), each correction a Jacobi-preconditioned CG solve that stays on the GPU. */
  async solveStatic(fext: Float64Array, u0: Float64Array, outer: number, residLinear: number, tol = 1e-4): Promise<Float64Array> {
    const N = this.N, n3 = 3 * N;
    this.write("fix", this.fixmask);
    const diag = diagStiffness(this.mesh, this.tab, this.mu, this.lam), dinv = new Float64Array(n3), free = new Float64Array(n3);
    for (let i = 0; i < N; i++) for (let k = 0; k < 3; k++) { free[3 * i + k] = (this.fixmask[i] >> k) & 1 ? 0 : 1; dinv[3 * i + k] = free[3 * i + k] / diag[3 * i + k]; }
    this.writeVec("dinv", dinv);
    const iter = [
      this.kElem("p", 1),
      this.kernel("gather1", gatherWGSL(1), ["start", "adj", "ef", "fix", "Ap"], N),
      this.kernel("dot0", dotWGSL(0), ["p", "Ap", "part"], Math.ceil(N / 64)),
      { ...this.kernel("scal0", scalarWGSL(0), ["part", "scal"], 1), groups: 1 },
      this.kernel("updXR", updXRWGSL, ["scal", "p", "Ap", "x", "r"], N),
      this.kernel("dot1", dotWGSL(1), ["r", "dinv", "part"], Math.ceil(N / 64)),
      { ...this.kernel("scal1", scalarWGSL(1), ["part", "scal"], 1), groups: 1 },
      this.kernel("updP", updPWGSL, ["scal", "r", "dinv", "p"], N),
    ];
    const u = Float64Array.from(u0), maxIter = Math.min(300000, 20 * n3 + 1000), t0 = performance.now(), batch = 50;
    let last = -1;
    this.cgIters = 0;
    for (let o = 0; o < outer; o++) {
      this.writeVec("u", u);
      const fint = await this.internalForce("u", residLinear);
      const r = new Float64Array(n3), p = new Float64Array(n3);
      let rz0 = 0;
      for (let q = 0; q < n3; q++) { r[q] = (fext[q] + fint[q]) * free[q]; p[q] = dinv[q] * r[q]; rz0 += r[q] * p[q]; }
      if (!(rz0 > 0)) break;
      this.writeVec("r", r); this.writeVec("p", p); this.writeVec("x", new Float64Array(n3));
      this.write("scal", new Float32Array([rz0, 0, 0, 0, 0, 0, 0, 0]));
      for (let it = 0; it < maxIter; it += batch) {
        this.submit(iter, batch);
        this.cgIters += batch;
        const rz = new Float32Array(await this.read("scal"))[0];
        // CG residuals of slender beams climb by orders of magnitude before they fall, so there is no
        // early-out on stagnation: converged (or NaN), or out of time
        if (!(rz > tol * tol * rz0) || performance.now() - t0 > 400e3) break;
      }
      const x = await this.readVec("x");
      let xn = 0;
      for (let q = 0; q < n3; q++) xn += x[q] * x[q];
      xn = Math.sqrt(xn);
      if (!Number.isFinite(xn) || (last >= 0 && xn > 0.3 * last)) break;   // correction no longer contracting
      for (let q = 0; q < n3; q++) u[q] += x[q];
      last = xn;
    }
    return u;
  }

  /** The two kernels of one explicit step. Call after fixmask and params are set. */
  stepKernels(): Kernel[] {
    this.write("fix", this.fixmask);
    return [this.kElem("u", 0), this.kernel("integrate", integrateWGSL, ["start", "adj", "ef", "X", "fix", "u", "v"], this.N)];
  }
  async steps(n: number) {
    const ks = this.stepKernels(), chunk = Math.max(1, Math.min(1000, Math.floor(4e7 / (this.E + 1))));
    for (let done = 0; done < n; done += chunk) {
      this.submit(ks, Math.min(chunk, n - done));
      await this.device.queue.onSubmittedWorkDone();
    }
  }
}

type In = Record<string, unknown> & { size: number[]; E: number; nu: number; density: number; gravity: number[]; cells: number[] };

function beamCells(size: number[], nu: number): number[] {
  const [L, w, h] = size, s = Math.min(w, h) / (nu > 0.35 ? 2 : 1);
  const c = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
  return [c(Math.ceil(L / s), 10, 60), c(Math.round(w / s), 1, 8), c(Math.round(h / s), 1, 8)];
}
function beamBody(device: GPUDevice, inp: In): { b: Body; cells: number[]; tip: number } {
  const cells = beamCells(inp.size, inp.nu), mesh = gridMesh(inp.size, cells, 2);
  const b = new Body(device, mesh, inp.E, inp.nu, inp.density);
  for (let i = 0; i < b.N; i++) if (mesh.X[3 * i] < 1e-9 * inp.size[0]) b.fixmask[i] = 7;
  const n = cells.map((c) => 2 * c + 1);
  return { b, cells, tip: (n[0] - 1) + n[0] * (cells[1] + n[1] * cells[2]) };
}

async function doStatic(device: GPUDevice, inp: In) {
  const { b, cells, tip } = beamBody(device, inp), g = inp.gravity;
  const fext = new Float64Array(3 * b.N);
  for (let i = 0; i < b.N; i++) for (let k = 0; k < 3; k++) fext[3 * i + k] = b.mass[i] * g[k];
  // loads are in the linear range: equilibrium with the small-strain stiffness of the same material;
  // the second pass is iterative refinement of the float32 solve
  const u = await b.solveStatic(fext, new Float64Array(3 * b.N), 2, 1);
  const gn = Math.hypot(g[0], g[1], g[2]);
  console.log(`static: cells ${cells} nodes ${b.N} tets ${b.E} cg iters ${b.cgIters}`);
  return { tipDeflection: gn > 0 ? (u[3 * tip] * g[0] + u[3 * tip + 1] * g[1] + u[3 * tip + 2] * g[2]) / gn : 0 };
}

async function doModal(device: GPUDevice, inp: In) {
  const { b, cells, tip } = beamBody(device, inp);
  const [L, w, h] = inp.size, E = inp.E, rho = inp.density;
  let g = [0, inp.gravity[1], inp.gravity[2]];               // transverse part excites bending
  if (Math.hypot(g[1], g[2]) < 1e-12) g = [0, 0, -9.81];
  const gn = Math.hypot(g[1], g[2]), dir = g.map((x) => x / gn);
  const thick = Math.abs(dir[2]) >= Math.abs(dir[1]) ? h : w;
  // rough beam-theory numbers, used only to size the excitation, the sampling and the run length
  const Test = 1 / (0.5596 * thick / (L * L) * Math.sqrt(E / (12 * rho)));
  const dEst = 1.5 * rho * gn * L ** 4 / (E * thick * thick);
  if (dEst > 1e-3 * L) g = g.map((x) => x * 1e-3 * L / dEst);
  const cell = [L / cells[0], w / cells[1], h / cells[2]];
  const dt = stableSubsteps(1.0, cell, E, inp.nu, rho, 2)[1];
  const m = Math.max(1, Math.floor(Test / 200 / dt));
  b.setParams({ g, damp: 0, dt, tip, dir });
  const maxSamples = 16384;
  b.make("hist", maxSamples * 4); b.make("count", new Uint32Array(4));
  const ks = b.stepKernels(), rec = { ...b.kernel("record", recordWGSL, ["u", "hist", "count"], 1), groups: 1 };
  const perSubmit = Math.max(1, Math.floor(1500 / m));
  const t0 = performance.now();
  let samples = 0, target = 2.6 * Test, ts: number[] = [], ys: number[] = [];
  for (;;) {
    while (samples * m * dt < target && samples < maxSamples - perSubmit) {
      const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
      for (let s = 0; s < perSubmit; s++) { for (let q = 0; q < m; q++) { b.run(pass, ks[0]); b.run(pass, ks[1]); } b.run(pass, rec); }
      pass.end(); device.queue.submit([enc.finish()]);
      samples += perSubmit;
      await device.queue.onSubmittedWorkDone();
    }
    const hst = new Float32Array(await b.read("hist", samples * 4));
    ts = [0]; ys = [0];
    for (let i = 0; i < samples; i++) { ts.push((i + 1) * m * dt); ys.push(hst[i]); }
    const mid = 0.5 * (Math.max(...ys) + Math.min(...ys));
    let ups = 0;
    for (let i = 0; i + 1 < ys.length; i++) if (ys[i] - mid < 0 && ys[i + 1] - mid >= 0) ups++;
    if (ups >= 3 || target > 12 * Test || samples >= maxSamples - perSubmit || performance.now() - t0 > 600e3) break;
    target += 0.5 * Test;
  }
  const el = (performance.now() - t0) / 1000;
  console.log(`modal: cells ${cells} nodes ${b.N} tets ${b.E} dt ${dt.toExponential(3)} steps ${samples * m} (${(samples * m / el).toFixed(0)} steps/s) samples ${samples}`);
  return { frequencyHz: fitFrequency(ts, ys) };
}

async function doStretch(device: GPUDevice, inp: In) {
  const [L, w, h] = inp.size, s = Math.min(w, h), strain = inp.strain as number;
  const c = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
  const cells = [c(Math.round(L / s), 2, 8), c(Math.round(w / s), 1, 4), c(Math.round(h / s), 1, 4)];
  const mesh = gridMesh(inp.size, cells, 2), X = mesh.X;
  const b = new Body(device, mesh, inp.E, inp.nu, 1000);
  const x0 = (i: number) => X[3 * i] < 1e-9 * L, x1 = (i: number) => X[3 * i] > L * (1 - 1e-9);
  for (let i = 0; i < b.N; i++) if (x0(i) || x1(i)) b.fixmask[i] = 1;   // axial only: faces slide in y, z
  const n = cells.map((q) => 2 * q + 1);
  b.fixmask[0] |= 6;                          // remove rigid translation in y, z
  b.fixmask[n[0] * (n[1] - 1)] |= 4;          // ... and rotation about x
  const u0 = new Float64Array(3 * b.N);
  for (let i = 0; i < b.N; i++) u0[3 * i] = strain * X[3 * i];
  const u = await b.solveStatic(new Float64Array(3 * b.N), u0, 4, 0);
  b.writeVec("u", u);
  const fint = await b.internalForce("u", 0);
  let force = 0;
  const mean = (axis: number, hi: boolean, len: number) => {
    let sum = 0, cnt = 0;
    for (let i = 0; i < b.N; i++) if (hi ? X[3 * i + axis] > len * (1 - 1e-9) : X[3 * i + axis] < 1e-9 * len) { sum += u[3 * i + axis]; cnt++; }
    return sum / cnt;
  };
  for (let i = 0; i < b.N; i++) if (x1(i)) force -= fint[3 * i];
  const ey = (mean(1, true, w) - mean(1, false, w)) / w, ez = (mean(2, true, h) - mean(2, false, h)) / h;
  console.log(`stretch: cells ${cells} nodes ${b.N} cg iters ${b.cgIters}`);
  return { lateralStrain: 0.5 * (ey + ez), axialStress: force / (w * h) };
}

async function doDynamic(device: GPUDevice, inp: In) {
  const { size, cells } = inp, dt = inp.dt as number, steps = inp.steps as number;
  const mesh = gridMesh(size, cells, 1), b = new Body(device, mesh, inp.E, inp.nu, inp.density);
  if ((inp.fixed ?? "x0") === "x0") for (let i = 0; i < b.N; i++) if (mesh.X[3 * i] < 1e-9 * size[0]) b.fixmask[i] = 7;
  const cell = [size[0] / cells[0], size[1] / cells[1], size[2] / cells[2]];
  const nsub = stableSubsteps(dt, cell, inp.E, inp.nu, inp.density, 1)[0];
  b.setParams({ g: inp.gravity, damp: (inp.damping as number) ?? 0, dt: dt / nsub });
  const t0 = performance.now();
  await b.steps(steps * nsub);
  const u = await b.readVec("u"), el = (performance.now() - t0) / 1000;
  console.log(`dynamic: nodes ${b.N} tets ${b.E} substeps/step ${nsub}, ${(steps * nsub / el).toFixed(0)} substeps/s`);
  return { positions: Array.from(mesh.X, (x, i) => x + u[i]) };
}

const WORK_BUDGET = 4.0e10;  // tets x substeps before meshing blocks of voxels instead of voxels (sim.py: 2e9 on CPU)
const MAX_TETS = 3.0e6;

async function doLabel(device: GPUDevice, inp: In) {
  const dims = inp.dims as number[], spacing = inp.spacing as number[], dt = inp.dt as number, steps = inp.steps as number;
  const labels = Deno.readFileSync(inp.labels as string);
  let nvox = 0;
  for (let i = 0; i < labels.length; i++) if (labels[i] === 1) nvox++;
  let c = 1, nsub = 1;
  for (; c <= 8; c++) {
    nsub = stableSubsteps(dt, spacing.map((s) => s * c), inp.E, inp.nu, inp.density, 1)[0];
    const tets = 6.0 * nvox / (c * c * c);
    if (c === 8 || (tets <= MAX_TETS && tets * nsub * steps <= WORK_BUDGET)) break;
  }
  const mesh = voxelMesh(labels, dims, spacing, c), X = mesh.X;
  if (c > 1) {     // a block mesh: scale it about its centre so it holds exactly the labelled volume
    const f = Math.cbrt(nvox / (mesh.cells * c * c * c)), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let q = 0; q < X.length; q++) { lo[q % 3] = Math.min(lo[q % 3], X[q]); hi[q % 3] = Math.max(hi[q % 3], X[q]); }
    for (let q = 0; q < X.length; q++) { const mid = 0.5 * (lo[q % 3] + hi[q % 3]); X[q] = mid + f * (X[q] - mid); }
    nsub = stableSubsteps(dt, spacing.map((s) => s * c * Math.min(f, 1)), inp.E, inp.nu, inp.density, 1)[0];
  }
  const b = new Body(device, mesh, inp.E, inp.nu, inp.density);
  b.setParams({ g: inp.gravity, damp: (inp.damping as number) ?? 0, dt: dt / nsub, ground: inp.groundZ as number });
  const t0 = performance.now();
  await b.steps(steps * nsub);
  const u = await b.readVec("u"), el = (performance.now() - t0) / 1000;
  const x = Float64Array.from(X, (v, i) => v + u[i]);
  let vol0 = 0, vol1 = 0, minZ = Infinity;
  const cen = [0, 0, 0];
  for (let e = 0; e < b.E; e++) {
    const [p0, p1, p2, p3] = [0, 1, 2, 3].map((a) => 3 * mesh.elems[4 * e + a]);
    const a = [x[p1] - x[p0], x[p1 + 1] - x[p0 + 1], x[p1 + 2] - x[p0 + 2]], bb = [x[p2] - x[p0], x[p2 + 1] - x[p0 + 1], x[p2 + 2] - x[p0 + 2]], cc = [x[p3] - x[p0], x[p3 + 1] - x[p0 + 1], x[p3 + 2] - x[p0 + 2]];
    const v = (a[0] * (bb[1] * cc[2] - bb[2] * cc[1]) - a[1] * (bb[0] * cc[2] - bb[2] * cc[0]) + a[2] * (bb[0] * cc[1] - bb[1] * cc[0])) / 6;
    vol1 += v; vol0 += b.tab.vol[e];
    for (let k = 0; k < 3; k++) cen[k] += v * (x[p0 + k] + x[p1 + k] + x[p2 + k] + x[p3 + k]) / 4;
  }
  for (let i = 0; i < b.N; i++) minZ = Math.min(minZ, x[3 * i + 2]);
  console.log(`label: voxels ${nvox} coarsen ${c} nodes ${b.N} tets ${b.E} substeps/step ${nsub}, ${(steps * nsub / el).toFixed(0)} substeps/s`);
  return { volume0: vol0, volume1: vol1, minZ, centroid: cen.map((v) => v / vol1), nodes: b.N, tets: b.E };
}

const VERBS: Record<string, (d: GPUDevice, i: In) => Promise<Record<string, unknown>>> = { static: doStatic, modal: doModal, stretch: doStretch, dynamic: doDynamic, label: doLabel };

if (import.meta.main) {
  const [verb, fin, fout] = Deno.args;
  if (!VERBS[verb] || !fin || !fout) { console.error("usage: run.ts <static|modal|stretch|dynamic|label> <in.json> <out.json>"); Deno.exit(2); }
  const inp = JSON.parse(Deno.readTextFileSync(fin)) as In;
  const { device } = await initDevice();
  device.addEventListener("uncapturederror", (e) => console.error("WebGPU error:", (e as GPUUncapturedErrorEvent).error.message));
  const t0 = performance.now();
  const out = await VERBS[verb](device, inp);
  Deno.writeTextFileSync(fout, JSON.stringify(out));
  const brief = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Array.isArray(v) && v.length > 8 ? `[${v.length} numbers]` : v]));
  console.log(`${verb}: ${((performance.now() - t0) / 1000).toFixed(1)} s`, brief);
  device.destroy();
}
