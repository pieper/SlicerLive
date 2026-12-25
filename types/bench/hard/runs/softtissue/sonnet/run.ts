// Corotational tet FEM on WebGPU compute shaders. Same algorithm as sim.py (Warp):
// linearly-implicit backward Euler, matrix-free Jacobi-preconditioned CG. All forces, matrix products,
// reductions, CG updates and integration run in WGSL; JavaScript only builds the mesh and drives batches.
//   deno run -A --unstable-webgpu run.ts <verb> <in.json> <out.json>
import { initDevice } from "../../../../../../render/device.ts";

type Any = any; // deno-lint-ignore no-explicit-any

// ------------------------------------------------------------------ mesh
const PERMS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/** Kuhn split: 6 tets per cell, path v0 -> +e_p0 -> +e_p1 -> +e_p2. corner(di,dj,dk,c) -> node id of cell c. */
function kuhn(ncell: number, corner: (di: number, dj: number, dk: number, c: number) => number): Uint32Array {
  const T = new Uint32Array(ncell * 6 * 4);
  let o = 0;
  for (const p of PERMS) {
    for (let c = 0; c < ncell; c++) {
      const d = [0, 0, 0];
      T[o++] = corner(0, 0, 0, c);
      d[p[0]] = 1; T[o++] = corner(d[0], d[1], d[2], c);
      d[p[1]] = 1; T[o++] = corner(d[0], d[1], d[2], c);
      d[p[2]] = 1; T[o++] = corner(d[0], d[1], d[2], c);
    }
  }
  return T;
}
function orientFix(X: Float64Array, T: Uint32Array) {
  for (let t = 0; t < T.length / 4; t++) {
    const a = T[4 * t] * 3, b = T[4 * t + 1] * 3, c = T[4 * t + 2] * 3, d = T[4 * t + 3] * 3;
    const u = [X[b] - X[a], X[b + 1] - X[a + 1], X[b + 2] - X[a + 2]], v = [X[c] - X[a], X[c + 1] - X[a + 1], X[c + 2] - X[a + 2]], w = [X[d] - X[a], X[d + 1] - X[a + 1], X[d + 2] - X[a + 2]];
    const det = u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0]) + u[2] * (v[0] * w[1] - v[1] * w[0]);
    if (det < 0) { const tmp = T[4 * t + 1]; T[4 * t + 1] = T[4 * t + 2]; T[4 * t + 2] = tmp; }
  }
}
function gridMesh(size: number[], cells: number[]) {
  const [nx, ny, nz] = cells, n = (nx + 1) * (ny + 1) * (nz + 1);
  const X = new Float64Array(n * 3);
  for (let k = 0; k <= nz; k++) for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
    const id = i + (nx + 1) * (j + (ny + 1) * k);
    X[3 * id] = i * size[0] / nx; X[3 * id + 1] = j * size[1] / ny; X[3 * id + 2] = k * size[2] / nz;
  }
  const nc = nx * ny * nz;
  const T = kuhn(nc, (di, dj, dk, c) => {
    const i = c % nx, j = Math.floor(c / nx) % ny, k = Math.floor(c / (nx * ny));
    return (i + di) + (nx + 1) * ((j + dj) + (ny + 1) * (k + dk));
  });
  orientFix(X, T);
  return { X, T };
}
function labelMesh(dims: number[], sp: number[], lab: Uint8Array) {
  const [ni, nj, nk] = dims;
  const cells: number[] = [];
  for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) if (lab[i + ni * (j + nj * k)] === 1) cells.push(i + ni * (j + nj * k));
  const nc = cells.length, nodeId = new Int32Array((ni + 1) * (nj + 1) * (nk + 1)).fill(-1);
  const cid = (di: number, dj: number, dk: number, c: number) => {
    const q = cells[c], i = q % ni, j = Math.floor(q / ni) % nj, k = Math.floor(q / (ni * nj));
    return (i + di) + (ni + 1) * ((j + dj) + (nj + 1) * (k + dk));
  };
  const T = kuhn(nc, cid);
  for (let t = 0; t < T.length; t++) nodeId[T[t]] = 1;
  let n = 0; for (let i = 0; i < nodeId.length; i++) if (nodeId[i] === 1) nodeId[i] = n++;
  const X = new Float64Array(n * 3);
  for (let g = 0; g < nodeId.length; g++) if (nodeId[g] >= 0) {
    const id = nodeId[g];
    X[3 * id] = (g % (ni + 1)) * sp[0]; X[3 * id + 1] = (Math.floor(g / (ni + 1)) % (nj + 1)) * sp[1]; X[3 * id + 2] = Math.floor(g / ((ni + 1) * (nj + 1))) * sp[2];
  }
  for (let t = 0; t < T.length; t++) T[t] = nodeId[T[t]];
  orientFix(X, T);
  return { X, T };
}
function geometry(X: Float64Array, T: Uint32Array, rho: number) {
  const nt = T.length / 4, n = X.length / 3;
  const g = new Float32Array(nt * 16), vol = new Float32Array(nt), massD = new Float64Array(n), volD = new Float64Array(nt);
  for (let t = 0; t < nt; t++) {
    const i0 = T[4 * t] * 3;
    const m: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; // columns of Dm
    for (let c = 0; c < 3; c++) { const ic = T[4 * t + 1 + c] * 3; for (let r = 0; r < 3; r++) m[c][r] = X[ic + r] - X[i0 + r]; }
    // Dm[r][c] = m[c][r]; det and inverse
    const a = (r: number, c: number) => m[c][r];
    const det = a(0, 0) * (a(1, 1) * a(2, 2) - a(1, 2) * a(2, 1)) - a(0, 1) * (a(1, 0) * a(2, 2) - a(1, 2) * a(2, 0)) + a(0, 2) * (a(1, 0) * a(2, 1) - a(1, 1) * a(2, 0));
    const inv = [
      [(a(1, 1) * a(2, 2) - a(1, 2) * a(2, 1)) / det, (a(0, 2) * a(2, 1) - a(0, 1) * a(2, 2)) / det, (a(0, 1) * a(1, 2) - a(0, 2) * a(1, 1)) / det],
      [(a(1, 2) * a(2, 0) - a(1, 0) * a(2, 2)) / det, (a(0, 0) * a(2, 2) - a(0, 2) * a(2, 0)) / det, (a(0, 2) * a(1, 0) - a(0, 0) * a(1, 2)) / det],
      [(a(1, 0) * a(2, 1) - a(1, 1) * a(2, 0)) / det, (a(0, 1) * a(2, 0) - a(0, 0) * a(2, 1)) / det, (a(0, 0) * a(1, 1) - a(0, 1) * a(1, 0)) / det],
    ];
    for (let b = 0; b < 3; b++) for (let r = 0; r < 3; r++) { g[16 * t + 4 * (b + 1) + r] = inv[b][r]; g[16 * t + r] -= inv[b][r]; }
    volD[t] = Math.abs(det) / 6; vol[t] = volD[t];
    for (let q = 0; q < 4; q++) massD[T[4 * t + q]] += rho * volD[t] / 4;
  }
  return { g, vol, mass: Float32Array.from(massD), volSum: volD.reduce((s, v) => s + v, 0) };
}
/** nsub cells through the thickness along the gravity axis; transverse width 2..6 cells. */
function beamCells(size: number[], gax: number, nsub: number, maxTets: number): number[] {
  const L = size[0], t = size[gax], o = size[3 - gax];
  let ds = t / nsub;
  for (;;) {
    let nL = Math.max(2, Math.round(L / ds)), nt = Math.max(2, Math.round(t / ds)), no = Math.min(6, Math.max(2, Math.round(o / ds)));
    nL += nL % 2; nt += nt % 2; no += no % 2;
    const c = [nL, 0, 0]; c[gax] = nt; c[3 - gax] = no;
    if (c[0] * c[1] * c[2] * 6 <= maxTets) return c;
    ds *= 1.08;
  }
}

// ------------------------------------------------------------------ WGSL
const HEAD = /* wgsl */ `
struct Params { n:u32, nt:u32, mode:u32, maskon:u32,
  lam:f32, mu:f32, pa:f32, pb:f32,
  kf:f32, kk:f32, kc:f32, dt:f32,
  gx:f32, gy:f32, gz:f32, ground:u32,
  groundZ:f32, p0:f32, p1:f32, p2:f32 };
fn polar(F: mat3x3<f32>) -> mat3x3<f32> {
  var R = F;
  for (var it = 0u; it < 30u; it++) {
    let c0 = R[0]; let c1 = R[1]; let c2 = R[2];
    let k0 = cross(c1, c2); let k1 = cross(c2, c0); let k2 = cross(c0, c1);
    let inv = 1.0 / dot(c0, k0);
    let n0 = (c0 + k0 * inv) * 0.5; let n1 = (c1 + k1 * inv) * 0.5; let n2 = (c2 + k2 * inv) * 0.5;
    let d = dot(abs(n0 - c0) + abs(n1 - c1) + abs(n2 - c2), vec3<f32>(1.0));
    R = mat3x3<f32>(n0, n1, n2);
    if (d < 1.0e-6) { break; }
  }
  return R;
}
fn gradF(x0: vec3<f32>, x1: vec3<f32>, x2: vec3<f32>, x3: vec3<f32>, g0: vec3<f32>, g1: vec3<f32>, g2: vec3<f32>, g3: vec3<f32>) -> mat3x3<f32> {
  return mat3x3<f32>(x0 * g0.x + x1 * g1.x + x2 * g2.x + x3 * g3.x,
                     x0 * g0.y + x1 * g1.y + x2 * g2.y + x3 * g3.y,
                     x0 * g0.z + x1 * g1.z + x2 * g2.z + x3 * g3.z);
}
`;
const WG = /* wgsl */ `
var<workgroup> sh: array<f32, 256>;
fn wgsum(lid: u32, v: f32) -> f32 {
  sh[lid] = v; workgroupBarrier();
  for (var s = 128u; s > 0u; s = s >> 1u) { if (lid < s) { sh[lid] += sh[lid + s]; } workgroupBarrier(); }
  let r = sh[0]; workgroupBarrier();
  return r;
}
`;
const sd = (b: number, ty: string, name: string, rw = false) => `@group(0) @binding(${b}) var<storage, ${rw ? "read_write" : "read"}> ${name}: ${ty};`;
const un = (b: number) => `@group(0) @binding(${b}) var<uniform> P: Params;`;
const V4 = "array<vec4<f32>>";

const SHADERS: Record<string, string> = {
  rot: `${HEAD}
${sd(0, V4, "x")} ${sd(1, "array<vec4<u32>>", "tets")} ${sd(2, V4, "g")} ${sd(3, "array<mat3x3<f32>>", "R", true)} ${un(4)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t = gid.x; if (t >= P.nt) { return; }
  let id = tets[t];
  R[t] = polar(gradF(x[id.x].xyz, x[id.y].xyz, x[id.z].xyz, x[id.w].xyz, g[4u * t].xyz, g[4u * t + 1u].xyz, g[4u * t + 2u].xyz, g[4u * t + 3u].xyz));
}`,
  elem: `${HEAD}
${sd(0, V4, "inp")} ${sd(1, "array<vec4<u32>>", "tets")} ${sd(2, V4, "g")} ${sd(3, "array<f32>", "vol")} ${sd(4, "array<mat3x3<f32>>", "R")} ${sd(5, V4, "contrib", true)} ${un(6)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t = gid.x; if (t >= P.nt) { return; }
  let Rm = R[t]; let V = vol[t];
  if (P.mode == 2u) {
    for (var a = 0u; a < 4u; a++) {
      let ga = g[4u * t + a].xyz; let rg = Rm * ga;
      contrib[4u * t + a] = vec4<f32>(V * ((P.lam + P.mu) * rg * rg + P.mu * dot(ga, ga) * vec3<f32>(1.0)), 0.0);
    }
    return;
  }
  let id = tets[t];
  let F = gradF(inp[id.x].xyz, inp[id.y].xyz, inp[id.z].xyz, inp[id.w].xyz, g[4u * t].xyz, g[4u * t + 1u].xyz, g[4u * t + 2u].xyz, g[4u * t + 3u].xyz);
  let S = transpose(Rm) * F;
  var eps = (S + transpose(S)) * 0.5;
  var sign = 1.0;
  if (P.mode == 0u) { eps = eps - mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0)); sign = -1.0; }
  let tr = eps[0][0] + eps[1][1] + eps[2][2];
  let sig = P.lam * tr * mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0)) + 2.0 * P.mu * eps;
  for (var a = 0u; a < 4u; a++) {
    contrib[4u * t + a] = vec4<f32>(sign * V * (Rm * (sig * g[4u * t + a].xyz)), 0.0);
  }
}`,
  gather: `${HEAD}
${sd(0, V4, "contrib")} ${sd(1, "array<u32>", "ns")} ${sd(2, "array<u32>", "nl")} ${sd(3, "array<f32>", "mass")} ${sd(4, V4, "mask")} ${sd(5, V4, "inp")} ${sd(6, V4, "out", true)} ${un(7)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  var s = vec3<f32>(0.0);
  for (var e = ns[i]; e < ns[i + 1u]; e++) { s += contrib[nl[e]].xyz; }
  var y = P.pa * mass[i] * inp[i].xyz + P.pb * s;
  if (P.maskon != 0u) { y = y * mask[i].xyz; }
  out[i] = vec4<f32>(y, 0.0);
}`,
  rhs: `${HEAD}
${sd(0, V4, "fint")} ${sd(1, V4, "kv")} ${sd(2, V4, "v")} ${sd(3, "array<f32>", "mass")} ${sd(4, V4, "mask")} ${sd(5, V4, "b", true)} ${un(6)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  let grav = vec3<f32>(P.gx, P.gy, P.gz); let m = mass[i];
  let y = P.kf * (fint[i].xyz + m * grav) - P.kk * kv[i].xyz - P.kc * m * v[i].xyz;
  b[i] = vec4<f32>(y * mask[i].xyz, 0.0);
}`,
  cginit: `${HEAD}${WG}
${sd(0, V4, "b")} ${sd(1, V4, "diag")} ${sd(2, V4, "sol", true)} ${sd(3, V4, "r", true)} ${sd(4, V4, "z", true)} ${sd(5, V4, "p", true)} ${sd(6, "array<f32>", "part", true)} ${un(7)}
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let i = gid.x; var val = 0.0;
  if (i < P.n) {
    let bb = b[i].xyz; let d = diag[i].xyz;
    let zz = select(vec3<f32>(0.0), bb / d, d > vec3<f32>(0.0));
    sol[i] = vec4<f32>(0.0); r[i] = vec4<f32>(bb, 0.0); z[i] = vec4<f32>(zz, 0.0); p[i] = vec4<f32>(zz, 0.0);
    val = dot(bb, zz);
  }
  let s = wgsum(lid.x, val);
  if (lid.x == 0u) { part[wid.x] = s; }
}`,
  dot: `${HEAD}${WG}
${sd(0, V4, "a")} ${sd(1, V4, "b")} ${sd(2, "array<f32>", "part", true)} ${un(3)}
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let i = gid.x; var val = 0.0;
  if (i < P.n) { val = dot(a[i].xyz, b[i].xyz); }
  let s = wgsum(lid.x, val);
  if (lid.x == 0u) { part[wid.x] = s; }
}`,
  reduce: `${HEAD}${WG}
${sd(0, "array<f32>", "part")} ${sd(1, "array<f32>", "sc", true)} ${un(2)}
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
  var s = 0.0;
  for (var i = lid.x; i < P.nt; i += 256u) { s += part[i]; }
  let S = wgsum(lid.x, s);
  if (lid.x == 0u) {
    if (P.mode == 0u) { sc[0] = S; sc[5] = S; }
    else if (P.mode == 1u) { sc[1] = S; sc[2] = select(0.0, sc[0] / S, S > 0.0 && sc[0] > 0.0); }
    else { sc[4] = S; sc[3] = select(0.0, S / sc[0], sc[0] > 0.0); sc[0] = S; }
  }
}`,
  upd1: `${HEAD}${WG}
${sd(0, V4, "sol", true)} ${sd(1, V4, "r", true)} ${sd(2, V4, "z", true)} ${sd(3, V4, "p")} ${sd(4, V4, "ap")} ${sd(5, V4, "diag")} ${sd(6, "array<f32>", "part", true)} ${sd(7, "array<f32>", "sc")} ${un(8)}
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let i = gid.x; var val = 0.0;
  if (i < P.n) {
    let alpha = sc[2];
    sol[i] = vec4<f32>(sol[i].xyz + alpha * p[i].xyz, 0.0);
    let rr = r[i].xyz - alpha * ap[i].xyz;
    let d = diag[i].xyz;
    let zz = select(vec3<f32>(0.0), rr / d, d > vec3<f32>(0.0));
    r[i] = vec4<f32>(rr, 0.0); z[i] = vec4<f32>(zz, 0.0);
    val = dot(rr, zz);
  }
  let s = wgsum(lid.x, val);
  if (lid.x == 0u) { part[wid.x] = s; }
}`,
  upd2: `${HEAD}
${sd(0, V4, "z")} ${sd(1, V4, "p", true)} ${sd(2, "array<f32>", "sc")} ${un(3)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  p[i] = vec4<f32>(z[i].xyz + sc[3] * p[i].xyz, 0.0);
}`,
  integ: `${HEAD}
${sd(0, V4, "x", true)} ${sd(1, V4, "v", true)} ${sd(2, V4, "dv")} ${sd(3, V4, "mask")} ${un(4)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  var vv = (v[i].xyz + dv[i].xyz) * mask[i].xyz;
  var xx = x[i].xyz + P.dt * vv;
  if (P.ground != 0u && xx.z < P.groundZ) { xx.z = P.groundZ; if (vv.z < 0.0) { vv.z = 0.0; } }
  x[i] = vec4<f32>(xx, 0.0); v[i] = vec4<f32>(vv, 0.0);
}`,
  expl: `${HEAD}
${sd(0, V4, "x", true)} ${sd(1, V4, "v", true)} ${sd(2, V4, "fint")} ${sd(3, "array<f32>", "mass")} ${sd(4, V4, "mask")} ${un(5)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  let vv = (v[i].xyz + (P.dt / mass[i]) * fint[i].xyz) * mask[i].xyz;
  v[i] = vec4<f32>(vv, 0.0); x[i] = vec4<f32>(x[i].xyz + P.dt * vv, 0.0);
}`,
  tip: `${HEAD}${WG}
${sd(0, V4, "x")} ${sd(1, "array<u32>", "idx")} ${sd(2, "array<f32>", "hist", true)} ${sd(3, "array<u32>", "cnt", true)} ${un(4)}
@compute @workgroup_size(256) fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
  let gh = vec3<f32>(P.gx, P.gy, P.gz); let m0 = vec3<f32>(P.p0, P.p1, P.p2);
  var s = vec3<f32>(0.0);
  for (var i = lid.x; i < P.nt; i += 256u) { s += x[idx[i]].xyz; }
  let sx = wgsum(lid.x, s.x); let sy = wgsum(lid.x, s.y); let sz = wgsum(lid.x, s.z);
  if (lid.x == 0u) {
    let m = vec3<f32>(sx, sy, sz) / f32(P.nt);
    let k = cnt[0];
    hist[k] = dot(m - m0, gh);
    cnt[0] = k + 1u;
  }
}`,
  contact: `${HEAD}
${sd(0, V4, "x")} ${sd(1, V4, "v")} ${sd(2, V4, "base")} ${sd(3, V4, "eff", true)} ${un(4)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  var m = base[i].xyz;
  let pred = x[i].z + P.dt * (v[i].z + P.dt * P.gz);
  if (pred < P.groundZ) { m.z = 0.0; }
  eff[i] = vec4<f32>(m, 0.0);
}`,
  addx: `${HEAD}
${sd(0, V4, "x", true)} ${sd(1, V4, "d")} ${un(2)}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= P.n) { return; }
  x[i] = vec4<f32>(x[i].xyz + d[i].xyz, 0.0);
}`,
};

// ------------------------------------------------------------------ solver
interface Cfg { pa: number; pb: number; kf: number; kk: number; kc: number; dt: number; grav: number[]; ground?: number }

class GpuSim {
  device!: GPUDevice;
  n: number; nt: number; X: Float64Array; T: Uint32Array; lam: number; mu: number;
  buf: Record<string, GPUBuffer> = {};
  pipe: Record<string, GPUComputePipeline> = {};
  nwg: number;
  volSum: number;
  passes: Record<string, { pipe: GPUComputePipeline; bg: GPUBindGroup; groups: number }> = {};
  readbuf!: GPUBuffer;
  xbuf!: GPUBuffer;
  constructor(public gpu: { device: GPUDevice }, X: Float64Array, T: Uint32Array, E: number, nu: number, rho: number, mask: Float32Array) {
    this.device = gpu.device;
    this.X = X; this.T = T; this.n = X.length / 3; this.nt = T.length / 4;
    this.lam = E * nu / ((1 + nu) * (1 - 2 * nu)); this.mu = E / (2 * (1 + nu));
    const { g, vol, mass, volSum } = geometry(X, T, rho);
    this.volSum = volSum; this.gHost = g;
    const n = this.n, nt = this.nt, dev = this.device;
    this.nwg = Math.ceil(n / 256);
    // node -> contribution CSR
    const ns = new Uint32Array(n + 1);
    for (let i = 0; i < T.length; i++) ns[T[i] + 1]++;
    for (let i = 0; i < n; i++) ns[i + 1] += ns[i];
    const fill = ns.slice(0, n), nl = new Uint32Array(T.length);
    for (let i = 0; i < T.length; i++) nl[fill[T[i]]++] = i;
    const mk = (name: string, size: number, usage = 0) => (this.buf[name] = dev.createBuffer({ size: Math.max(16, size), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | usage }));
    const up = (name: string, data: ArrayBufferView) => { mk(name, data.byteLength); dev.queue.writeBuffer(this.buf[name], 0, data as Any); };
    up("tets", T); up("g", g); up("vol", vol); up("mass", mass); up("ns", ns); up("nl", nl);
    const x4 = new Float32Array(n * 4), m4 = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { x4[4 * i + c] = X[3 * i + c]; m4[4 * i + c] = mask[3 * i + c]; }
    up("x", x4); up("mask", m4); up("maskEff", m4);
    for (const nm of ["v", "fint", "kv", "b", "diag", "sol", "r", "z", "p", "ap", "ones"]) mk(nm, n * 16);
    dev.queue.writeBuffer(this.buf.ones, 0, new Float32Array(n * 4).fill(1));
    mk("R", nt * 48); mk("contrib", nt * 4 * 16); mk("part", this.nwg * 4 + 16); mk("sc", 32);
    this.readbuf = dev.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    this.xbuf = dev.createBuffer({ size: n * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    for (const [k, code] of Object.entries(SHADERS)) {
      this.pipe[k] = dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code }), entryPoint: "main" } });
    }
  }
  uni(o: Partial<Record<string, number>>, modeU32: Record<string, number> = {}): GPUBuffer {
    const ab = new ArrayBuffer(80), u = new Uint32Array(ab), f = new Float32Array(ab);
    u[0] = this.n; u[1] = this.nt;
    const set = (key: string, idx: number, isU: boolean, val?: number) => { if (val !== undefined) (isU ? u : f)[idx] = val; };
    set("mode", 2, true, modeU32.mode); set("maskon", 3, true, modeU32.maskon);
    if (modeU32.nt !== undefined) u[1] = modeU32.nt;
    set("lam", 4, false, o.lam); set("mu", 5, false, o.mu); set("pa", 6, false, o.pa); set("pb", 7, false, o.pb);
    set("kf", 8, false, o.kf); set("kk", 9, false, o.kk); set("kc", 10, false, o.kc); set("dt", 11, false, o.dt);
    set("gx", 12, false, o.gx); set("gy", 13, false, o.gy); set("gz", 14, false, o.gz);
    set("ground", 15, true, modeU32.ground); set("groundZ", 16, false, o.groundZ); set("p0", 17, false, o.p0); set("p1", 18, false, o.p1); set("p2", 19, false, o.p2);
    const b = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(b, 0, ab);
    return b;
  }
  pass(name: string, kernel: string, bufs: (GPUBuffer | string)[], groups: number, uniform: GPUBuffer) {
    const pipe = this.pipe[kernel];
    const entries = [...bufs.map((b, i) => ({ binding: i, resource: { buffer: typeof b === "string" ? this.buf[b] : b } })), { binding: bufs.length, resource: { buffer: uniform } }];
    this.passes[name] = { pipe, bg: this.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }), groups };
  }
  cfg!: Cfg;
  lastIters = 0;
  configure(c: Cfg) {
    this.cfg = c;
    const n = this.n, nt = this.nt, g64 = Math.ceil(n / 64), t64 = Math.ceil(nt / 64), w256 = this.nwg;
    const base = { lam: this.lam, mu: this.mu };
    const [gx, gy, gz] = c.grav;
    const U0 = this.uni({ ...base }, { mode: 0 }), U1 = this.uni({ ...base }, { mode: 1 }), U2 = this.uni({ ...base }, { mode: 2 });
    const Un = this.uni({}, {});
    this.pass("rot", "rot", ["x", "tets", "g", "R"], t64, Un);
    this.pass("elemX", "elem", ["x", "tets", "g", "vol", "R", "contrib"], t64, U0);
    this.pass("elemV", "elem", ["v", "tets", "g", "vol", "R", "contrib"], t64, U1);
    this.pass("elemP", "elem", ["p", "tets", "g", "vol", "R", "contrib"], t64, U1);
    this.pass("elemD", "elem", ["x", "tets", "g", "vol", "R", "contrib"], t64, U2);
    const MK = c.ground !== undefined ? "maskEff" : "mask";
    this.pass("contact", "contact", ["x", "v", "mask", "maskEff"], g64, this.uni({ dt: c.dt, gz, groundZ: c.ground ?? 0 }));
    const GR = this.uni({ pa: 0, pb: 1 }, { maskon: 0 });
    this.pass("gFint", "gather", ["contrib", "ns", "nl", "mass", "mask", "x", "fint"], g64, GR);
    this.pass("gKv", "gather", ["contrib", "ns", "nl", "mass", "mask", "x", "kv"], g64, GR);
    this.pass("gA", "gather", ["contrib", "ns", "nl", "mass", MK, "p", "ap"], g64, this.uni({ pa: c.pa, pb: c.pb }, { maskon: 1 }));
    this.pass("gDiag", "gather", ["contrib", "ns", "nl", "mass", MK, "ones", "diag"], g64, this.uni({ pa: c.pa, pb: c.pb }, { maskon: 1 }));
    this.pass("rhs", "rhs", ["fint", "kv", "v", "mass", MK, "b"], g64, this.uni({ kf: c.kf, kk: c.kk, kc: c.kc, gx, gy, gz }));
    this.pass("cginit", "cginit", ["b", "diag", "sol", "r", "z", "p", "part"], w256, Un);
    this.pass("dot", "dot", ["p", "ap", "part"], w256, Un);
    const R = (m: number) => this.uni({}, { mode: m, nt: this.nwg });
    this.pass("red0", "reduce", ["part", "sc"], 1, R(0));
    this.pass("red1", "reduce", ["part", "sc"], 1, R(1));
    this.pass("red2", "reduce", ["part", "sc"], 1, R(2));
    this.pass("upd1", "upd1", ["sol", "r", "z", "p", "ap", "diag", "part", "sc"], w256, Un);
    this.pass("upd2", "upd2", ["z", "p", "sc"], g64, Un);
    this.pass("integ", "integ", ["x", "v", "sol", MK], g64, this.uni({ dt: c.dt, groundZ: c.ground ?? 0 }, { ground: c.ground === undefined ? 0 : 1 }));
    this.pass("addx", "addx", ["x", "sol"], g64, Un);
    this.pass("expl", "expl", ["x", "v", "fint", "mass", "mask"], g64, this.uni({ dt: c.dt }));
  }
  run(enc: GPUCommandEncoder, names: string[]) {
    const p = enc.beginComputePass();
    for (const nm of names) { const s = this.passes[nm]; p.setPipeline(s.pipe); p.setBindGroup(0, s.bg); p.dispatchWorkgroups(s.groups); }
    p.end();
  }
  async readSc(enc: GPUCommandEncoder): Promise<Float32Array> {
    enc.copyBufferToBuffer(this.buf.sc, 0, this.readbuf, 0, 32);
    this.device.pushErrorScope("validation");
    this.device.queue.submit([enc.finish()]);
    const err = await this.device.popErrorScope();
    if (err) console.error("VALIDATION", err.message);
    await this.readbuf.mapAsync(GPUMapMode.READ);
    const a = new Float32Array(this.readbuf.getMappedRange().slice(0));
    this.readbuf.unmap();
    return a;
  }
  /** Solve A sol = b (b, diag prepared by `pre`). Returns iterations. */
  async cg(pre: string[], tol: number, maxit: number, batch: number): Promise<number> {
    let enc = this.device.createCommandEncoder();
    this.run(enc, [...pre, "gDiag", "cginit", "red0"]);
    const iter = ["elemP", "gA", "dot", "red1", "upd1", "red2", "upd2"];
    let it = 0, first = true;
    for (;;) {
      const b = Math.min(first ? Math.min(300, Math.max(batch, Math.floor(this.lastIters * 0.9))) : batch, maxit - it);
      first = false;
      for (let k = 0; k < b; k++) this.run(enc, iter);
      it += b;
      const sc = await this.readSc(enc);
      const rz = sc[0], rz0 = sc[5];
      if (!(rz > tol * tol * rz0) || it >= maxit || !isFinite(rz)) { this.lastIters = it; return it; }
      enc = this.device.createCommandEncoder();
    }
  }
  async staticNewton(grav: number[], iters = 2, tol = 1e-6): Promise<number> {
    this.configure({ pa: 0, pb: 1, kf: 1, kk: 0, kc: 0, dt: 0, grav });
    let tot = 0;
    for (let k = 0; k < iters; k++) {
      tot += await this.cg(["rot", "elemX", "gFint", "rhs", "rot", "elemD"], tol, 8000, 50);
      const enc = this.device.createCommandEncoder(); this.run(enc, ["addx"]); this.device.queue.submit([enc.finish()]);
    }
    return tot;
  }
  async step(tol = 1e-5, batch = 8): Promise<number> {
    const pre0 = this.cfg.ground !== undefined ? ["contact"] : [];
    const it = await this.cg([...pre0, "rot", "elemX", "gFint", "elemV", "gKv", "rhs", "elemD"], tol, 4000, batch);
    const enc = this.device.createCommandEncoder(); this.run(enc, ["integ"]); this.device.queue.submit([enc.finish()]);
    return it;
  }
  setDynamics(dt: number, damping: number, grav: number[], ground?: number) {
    this.configure({ pa: 1 + dt * damping, pb: dt * dt, kf: dt, kk: dt * dt, kc: dt * damping, dt, grav, ground });
  }
  /** Largest stable explicit step: a fraction of (smallest element altitude / dilatational wave speed). */
  explicitDt(rho: number, safety = 0.35): number {
    let gmax = 0; const g = this.gHost;
    for (let t = 0; t < this.nt; t++) for (let a = 0; a < 4; a++) gmax = Math.max(gmax, Math.hypot(g[16 * t + 4 * a], g[16 * t + 4 * a + 1], g[16 * t + 4 * a + 2]));
    return safety * (1 / gmax) / Math.sqrt((this.lam + 2 * this.mu) / rho);
  }
  gHost!: Float32Array;
  /** Free vibration with symplectic Euler, recording mean tip displacement along gh each step on the GPU.
   *  Returns the history (one value per step) up to the first `want` zero crossings. */
  async explicitRun(dt: number, maxSteps: number, tip: number[], gh: number[], m0: number[], want: number): Promise<{ hist: Float32Array; ok: boolean }> {
    const dev = this.device;
    this.configure({ pa: 0, pb: 1, kf: 1, kk: 0, kc: 0, dt, grav: [0, 0, 0] });
    const tipBuf = dev.createBuffer({ size: tip.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    dev.queue.writeBuffer(tipBuf, 0, new Uint32Array(tip));
    const hist = dev.createBuffer({ size: (maxSteps + 4) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const cnt = dev.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    dev.queue.writeBuffer(cnt, 0, new Uint32Array(4));
    const rd = dev.createBuffer({ size: (maxSteps + 4) * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    this.pass("tip", "tip", ["x", tipBuf, hist, cnt], 1, this.uni({ gx: gh[0], gy: gh[1], gz: gh[2], p0: m0[0], p1: m0[1], p2: m0[2] }, { nt: tip.length }));
    // refresh the rotation every 8 steps, as in sim.py (samples every 4th step)
    const first = ["rot", "elemX", "gFint", "expl"], other = ["elemX", "gFint", "expl"];
    const BATCH = 800;
    let done = 0, y0 = 0, ok = true, crossings = 0, last = 0, out = new Float32Array(0);
    while (done < maxSteps) {
      const nb = Math.min(BATCH, maxSteps - done);
      const enc = dev.createCommandEncoder(); const p = enc.beginComputePass();
      for (let k = 0; k < nb; k++) {
        const names = (done + k) % 8 === 0 ? first : other;
        for (const nm of [...names, ...(((done + k) % 4 === 3) ? ["tip"] : [])]) { const s = this.passes[nm]; p.setPipeline(s.pipe); p.setBindGroup(0, s.bg); p.dispatchWorkgroups(s.groups); }
      }
      p.end();
      enc.copyBufferToBuffer(hist, 0, rd, 0, (maxSteps + 4) * 4);
      dev.queue.submit([enc.finish()]);
      await rd.mapAsync(GPUMapMode.READ);
      out = new Float32Array(rd.getMappedRange().slice(0)); rd.unmap();
      done += nb;
      const m = Math.floor(done / 4);
      if (m > 0) y0 = y0 || 1;
      for (let i = last; i < m; i++) {
        const y = out[i];
        if (!isFinite(y)) { ok = false; break; }
        if (i > 0 && ((out[i - 1] > 0 && y <= 0) || (out[i - 1] < 0 && y >= 0))) crossings++;
      }
      last = Math.max(last, m);
      if (!ok || crossings >= want) break;
    }
    for (const b of [tipBuf, hist, cnt, rd]) b.destroy();
    return { hist: out.slice(0, Math.floor(done / 4)), ok };
  }

  async pos(): Promise<Float64Array> {
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.buf.x, 0, this.xbuf, 0, this.n * 16);
    this.device.queue.submit([enc.finish()]);
    await this.xbuf.mapAsync(GPUMapMode.READ);
    const a = new Float32Array(this.xbuf.getMappedRange().slice(0));
    this.xbuf.unmap();
    const out = new Float64Array(this.n * 3);
    for (let i = 0; i < this.n; i++) for (let c = 0; c < 3; c++) out[3 * i + c] = a[4 * i + c];
    return out;
  }
  setX(P: Float64Array) {
    const x4 = new Float32Array(this.n * 4);
    for (let i = 0; i < this.n; i++) for (let c = 0; c < 3; c++) x4[4 * i + c] = P[3 * i + c];
    this.device.queue.writeBuffer(this.buf.x, 0, x4);
    this.device.queue.writeBuffer(this.buf.v, 0, new Float32Array(this.n * 4));
  }
  async fint(): Promise<Float64Array> {
    this.configure({ pa: 0, pb: 1, kf: 1, kk: 0, kc: 0, dt: 0, grav: [0, 0, 0] });
    const enc = this.device.createCommandEncoder(); this.run(enc, ["rot", "elemX", "gFint"]);
    enc.copyBufferToBuffer(this.buf.fint, 0, this.xbuf, 0, this.n * 16);
    this.device.queue.submit([enc.finish()]);
    await this.xbuf.mapAsync(GPUMapMode.READ);
    const a = new Float32Array(this.xbuf.getMappedRange().slice(0)); this.xbuf.unmap();
    const out = new Float64Array(this.n * 3);
    for (let i = 0; i < this.n; i++) for (let c = 0; c < 3; c++) out[3 * i + c] = a[4 * i + c];
    return out;
  }
  destroy() { for (const b of Object.values(this.buf)) b.destroy(); }
}

// ------------------------------------------------------------------ verbs
const norm = (g: number[]) => Math.hypot(g[0], g[1], g[2]);
function beamMask(X: Float64Array, size: number[]): Float32Array {
  const m = new Float32Array(X.length).fill(1);
  for (let i = 0; i < X.length / 3; i++) if (X[3 * i] < 1e-9 * size[0]) { m[3 * i] = m[3 * i + 1] = m[3 * i + 2] = 0; }
  return m;
}
const tipNodes = (X: Float64Array, L: number) => { const r: number[] = []; for (let i = 0; i < X.length / 3; i++) if (X[3 * i] > L * (1 - 1e-9)) r.push(i); return r; };
const meanOf = (P: Float64Array, ids: number[]) => { const m = [0, 0, 0]; for (const i of ids) for (let c = 0; c < 3; c++) m[c] += P[3 * i + c] / ids.length; return m; };
const dotv = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

async function makeBeam(gpu: Any, d: Any, gax: number, nsub: number, maxTets: number) {
  const cells = beamCells(d.size, gax, nsub, maxTets);
  const { X, T } = gridMesh(d.size, cells);
  const sim = new GpuSim(gpu, X, T, d.E, d.nu, d.density, beamMask(X, d.size));
  return { sim, X, cells };
}

async function doStatic(gpu: Any, d: Any) {
  const { sim, X } = await makeBeam(gpu, d, Math.abs(d.gravity[2]) >= Math.abs(d.gravity[1]) ? 2 : 1, 10, 130000);
  await sim.staticNewton(d.gravity);
  const P = await sim.pos();
  const tip = tipNodes(X, d.size[0]);
  const m = meanOf(P, tip), m0 = meanOf(X, tip);
  const gn = norm(d.gravity), gh = d.gravity.map((v: number) => v / gn);
  sim.destroy();
  return { tipDeflection: dotv([m[0] - m0[0], m[1] - m0[1], m[2] - m0[2]], gh) };
}

async function doModal(gpu: Any, d: Any) {
  const { size, E, nu, density: rho } = d, L = size[0];
  let g = d.gravity; if (norm(g) === 0) g = [0, 0, -9.81];
  const gax = Math.abs(g[2]) >= Math.abs(g[1]) ? 2 : 1;
  const t = size[gax], bw = size[3 - gax], A = size[1] * size[2], I = bw * t ** 3 / 12;
  const fEst = (1.875 ** 2 / (2 * Math.PI)) * Math.sqrt(E * I / (rho * A * L ** 4));
  const gn = norm(g), gh = g.map((v: number) => v / gn);
  const { sim, X } = await makeBeam(gpu, d, gax, 8, 36000);
  await sim.staticNewton(g, 1);
  const u0 = await sim.pos();
  const tip = tipNodes(X, L), m0 = meanOf(X, tip);
  const tm = meanOf(u0, tip), tip0 = dotv([tm[0] - m0[0], tm[1] - m0[1], tm[2] - m0[2]], gh);
  const scale = 0.01 * L / Math.max(Math.abs(tip0), 1e-30);
  const xinit = new Float64Array(X.length);
  for (let i = 0; i < X.length; i++) xinit[i] = X[i] + scale * (u0[i] - X[i]);
  let dt = sim.explicitDt(rho), f = fEst;
  for (let attempt = 0; attempt < 3; attempt++) {
    sim.setX(xinit);
    const maxSteps = Math.floor(4.5 / fEst / dt);
    const { hist, ok } = await sim.explicitRun(dt, maxSteps, tip, gh, m0, 6);
    if (!ok || hist.some((y) => Math.abs(y) > 50 * Math.abs(tip0 * scale) + 1e-9)) { dt *= 0.5; continue; }
    const cross: number[] = []; const h4 = 4 * dt;
    let prev = dotv(meanOf(xinit, tip).map((v, c) => v - m0[c]), gh);
    for (let i = 0; i < hist.length; i++) {
      const y = hist[i];
      if ((prev > 0 && y <= 0) || (prev < 0 && y >= 0)) cross.push(i * h4 + h4 * (prev / (prev - y)));
      prev = y;
      if (cross.length >= 6) break;
    }
    if (cross.length >= 3) f = 1 / (2 * (cross[cross.length - 1] - cross[0]) / (cross.length - 1));
    break;
  }
  sim.destroy();
  return { frequencyHz: f };
}

async function doStretch(gpu: Any, d: Any) {
  const { size, E, nu, strain } = d, [L, w, h] = size;
  const { X, T } = gridMesh(size, [6, 4, 4]);
  const n = X.length / 3, mask = new Float32Array(n * 3).fill(1);
  const face0: number[] = [], faceL: number[] = [];
  for (let i = 0; i < n; i++) {
    if (X[3 * i] < 1e-9 * L) { face0.push(i); mask[3 * i] = 0; }
    if (X[3 * i] > L * (1 - 1e-9)) { faceL.push(i); mask[3 * i] = 0; }
  }
  for (const i of face0) {
    const yc = Math.abs(X[3 * i + 1] - w / 2) < 1e-9 * w;
    if (yc && Math.abs(X[3 * i + 2] - h / 2) < 1e-9 * h) { mask[3 * i + 1] = 0; mask[3 * i + 2] = 0; }
    if (yc && X[3 * i + 2] < 1e-9 * h) mask[3 * i + 1] = 0;
  }
  const sim = new GpuSim(gpu, X, T, E, nu, 1, mask);
  const xi = Float64Array.from(X); for (const i of faceL) xi[3 * i] = L * (1 + strain);
  sim.setX(xi);
  await sim.staticNewton([0, 0, 0], 2, 1e-7);
  const f = await sim.fint();
  let reac = 0; for (const i of faceL) reac -= f[3 * i];
  const P = await sim.pos();
  const ext = (c: number) => { let lo = Infinity, hi = -Infinity; for (let i = 0; i < n; i++) { lo = Math.min(lo, P[3 * i + c]); hi = Math.max(hi, P[3 * i + c]); } return hi - lo; };
  sim.destroy();
  return { lateralStrain: ((ext(1) / w - 1) + (ext(2) / h - 1)) / 2, axialStress: reac / (w * h) };
}

async function doDynamic(gpu: Any, d: Any) {
  const { X, T } = gridMesh(d.size, d.cells);
  const sim = new GpuSim(gpu, X, T, d.E, d.nu, d.density, beamMask(X, d.size));
  sim.setDynamics(d.dt, d.damping, d.gravity);
  const t0 = performance.now(); let its = 0;
  for (let s = 0; s < d.steps; s++) its += await sim.step(1e-6);
  const el = (performance.now() - t0) / 1000;
  console.log(`dynamic: ${X.length / 3} nodes ${T.length / 4} tets ${d.steps} steps in ${el.toFixed(2)}s = ${(d.steps / el).toFixed(1)} steps/s, avg CG ${(its / Math.max(1, d.steps)).toFixed(1)}`);
  const P = await sim.pos(); sim.destroy();
  return { positions: Array.from(P) };
}

async function doLabel(gpu: Any, d: Any) {
  const lab = Deno.readFileSync(d.labels);
  const { X, T } = labelMesh(d.dims, d.spacing, lab);
  const n = X.length / 3;
  const sim = new GpuSim(gpu, X, T, d.E, d.nu, d.density, new Float32Array(n * 3).fill(1));
  // impact substeps: keep (impact speed * dt) below ~0.3 of the smallest element altitude
  let zmin = Infinity; for (let i = 0; i < n; i++) zmin = Math.min(zmin, X[3 * i + 2]);
  const H = Math.max(0, zmin - d.groundZ), vimp = Math.sqrt(2 * Math.abs(d.gravity[2]) * H);
  let gmax = 0; for (let k = 0; k < sim.nt * 4; k++) gmax = Math.max(gmax, Math.hypot(sim.gHost[4 * k], sim.gHost[4 * k + 1], sim.gHost[4 * k + 2]));
  const nsub = Math.min(16, Math.max(1, Math.ceil(d.dt * vimp / (0.3 / gmax))));
  sim.setDynamics(d.dt / nsub, d.damping, d.gravity, d.groundZ);
  const t0 = performance.now();
  for (let s = 0; s < d.steps * nsub; s++) await sim.step(1e-5);
  const el = (performance.now() - t0) / 1000;
  console.log(`label: ${n} nodes ${T.length / 4} tets ${d.steps} steps in ${el.toFixed(2)}s = ${(d.steps / el).toFixed(1)} steps/s`);
  const P = await sim.pos();
  let v1 = 0, minZ = Infinity; const cen = [0, 0, 0];
  for (let i = 0; i < n; i++) { minZ = Math.min(minZ, P[3 * i + 2]); for (let c = 0; c < 3; c++) cen[c] += P[3 * i + c] / n; }
  for (let t = 0; t < T.length / 4; t++) {
    const a = T[4 * t] * 3, u = [0, 0, 0].map((_, c) => P[T[4 * t + 1] * 3 + c] - P[a + c]), v = [0, 0, 0].map((_, c) => P[T[4 * t + 2] * 3 + c] - P[a + c]), w = [0, 0, 0].map((_, c) => P[T[4 * t + 3] * 3 + c] - P[a + c]);
    v1 += (u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0]) + u[2] * (v[0] * w[1] - v[1] * w[0])) / 6;
  }
  const out = { volume0: sim.volSum, volume1: v1, minZ, centroid: cen, nodes: n, tets: T.length / 4 };
  sim.destroy();
  return out;
}

if (import.meta.main) {
  const [verb, fin, fout] = Deno.args;
  const d = JSON.parse(Deno.readTextFileSync(fin));
  const gpu = await initDevice();
  gpu.device.addEventListener("uncapturederror", (e: Any) => { console.error("GPU ERROR", e.error?.message ?? e); });
  const verbs: Record<string, (g: Any, d: Any) => Promise<Any>> = { static: doStatic, modal: doModal, stretch: doStretch, dynamic: doDynamic, label: doLabel };
  if (!verbs[verb]) { console.error("unknown verb " + verb); Deno.exit(2); }
  const out = await verbs[verb](gpu, d);
  Deno.writeTextFileSync(fout, JSON.stringify(out));
  const { positions: _p, ...rest } = out as Any;
  console.log(verb, JSON.stringify(rest));
  Deno.exit(0);
}
