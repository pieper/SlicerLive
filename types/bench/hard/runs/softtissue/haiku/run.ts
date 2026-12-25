// WebGPU port of sim.py (soft-tissue TET10 neo-Hookean solver).
//   deno run -A --unstable-webgpu run.ts <static|modal|stretch|dynamic|label> <in.json> <out.json>
//
// Same mesh rule, same element formulation and same time integration as sim.py. The element
// forces, nodal gather, integration, power and volume reductions all run in WGSL compute
// shaders. The host only builds the topology (CSR adjacency, Kuhn split) and reads back the
// scalars that drive kinetic damping and convergence.
import { initDevice, type Gpu } from "../../../../../../render/device.ts";

// ---------------------------------------------------------------- mesh (topology, host side)
const PERMS: [number[], number[]][] = [
  [[1, 0, 0], [1, 1, 0]], [[1, 0, 0], [1, 0, 1]], [[0, 1, 0], [1, 1, 0]],
  [[0, 1, 0], [0, 1, 1]], [[0, 0, 1], [1, 0, 1]], [[0, 0, 1], [0, 1, 1]],
];
const MID: [number, number][] = [[0, 1], [1, 2], [0, 2], [0, 3], [1, 3], [2, 3]];
const SAFETY = 0.1;
const ELEM_PER_H = 2;
const CHUNK = 200; // time steps per command buffer

interface Mesh { pos: Float64Array; conn: Uint32Array; nv: number; nodeOfGrid: Int32Array; gridOfVertex: Int32Array; }

function buildMesh(nx: number, ny: number, nz: number, dx: number, dy: number, dz: number, active?: Uint8Array): Mesh {
  const nvg = (nx + 1) * (ny + 1) * (nz + 1);
  const vidx = (i: number, j: number, k: number) => i + (nx + 1) * (j + (ny + 1) * k);
  const used = new Uint8Array(nvg);
  const tets: number[][] = [];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (active && !active[i + nx * (j + ny * k)]) continue;
    for (const [a, b] of PERMS) {
      tets.push([vidx(i, j, k), vidx(i + a[0], j + a[1], k + a[2]), vidx(i + b[0], j + b[1], k + b[2]), vidx(i + 1, j + 1, k + 1)]);
    }
  }
  for (const g of tets) for (const v of g) used[v] = 1;
  const nodeOfGrid = new Int32Array(nvg).fill(-1);
  const gridOfVertex: number[] = [];
  for (let g = 0; g < nvg; g++) if (used[g]) { nodeOfGrid[g] = gridOfVertex.length; gridOfVertex.push(g); }
  const vpos = (g: number): [number, number, number] => [(g % (nx + 1)) * dx, (Math.floor(g / (nx + 1)) % (ny + 1)) * dy, Math.floor(g / ((nx + 1) * (ny + 1))) * dz];
  const posList: number[] = [];
  for (const g of gridOfVertex) posList.push(...vpos(g));
  const midId = new Map<number, number>();
  const nv = gridOfVertex.length;
  const conn: number[] = [];
  const P = (n: number) => [posList[3 * n], posList[3 * n + 1], posList[3 * n + 2]];
  for (const g of tets) {
    const c = g.map((v) => nodeOfGrid[v]);
    const p = c.map(P);
    const u = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
    const v = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
    const w = [p[3][0] - p[0][0], p[3][1] - p[0][1], p[3][2] - p[0][2]];
    const det = u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0]) + u[2] * (v[0] * w[1] - v[1] * w[0]);
    if (det < 0) { const t = c[2]; c[2] = c[3]; c[3] = t; }
    const row = [...c];
    for (const [a, b] of MID) {
      const lo = Math.min(c[a], c[b]), hi = Math.max(c[a], c[b]);
      const key = lo * 1e7 + hi;
      let id = midId.get(key);
      if (id === undefined) {
        id = posList.length / 3;
        midId.set(key, id);
        const pa = P(lo), pb = P(hi);
        posList.push(0.5 * (pa[0] + pb[0]), 0.5 * (pa[1] + pb[1]), 0.5 * (pa[2] + pb[2]));
      }
      row.push(id);
    }
    conn.push(...row);
  }
  return { pos: Float64Array.from(posList), conn: Uint32Array.from(conn), nv, nodeOfGrid, gridOfVertex: Int32Array.from(gridOfVertex) };
}

// ---------------------------------------------------------------- WGSL
const WGSL = /* wgsl */ `
struct Par {
  lameL: f32, lameM: f32, dt: f32, damp: f32,
  gx: f32, gy: f32, gz: f32, groundZ: f32,
  groundW2: f32, reset: u32, groundOn: u32, nNodes: u32,
  nElems: u32, rho: f32, sc: f32, pad2: u32,
};
@group(0) @binding(0)  var<storage, read> rest: array<f32>;
@group(0) @binding(1)  var<storage, read> conn: array<u32>;
@group(0) @binding(2)  var<storage, read_write> gl: array<f32>;
@group(0) @binding(3)  var<storage, read_write> vol: array<f32>;
@group(0) @binding(4)  var<storage, read> adjStart: array<u32>;
@group(0) @binding(5)  var<storage, read> adj: array<u32>;
@group(0) @binding(6)  var<storage, read_write> mass: array<f32>;
@group(0) @binding(7)  var<storage, read_write> pos: array<f32>;
@group(0) @binding(8)  var<storage, read_write> H: array<f32>;
@group(0) @binding(9)  var<storage, read_write> F: array<f32>;
@group(0) @binding(10) var<storage, read_write> vel: array<f32>;
@group(0) @binding(11) var<storage, read> pinmask: array<f32>;
@group(0) @binding(12) var<storage, read> pinval: array<f32>;
@group(0) @binding(13) var<storage, read_write> pw: array<f32>;
@group(0) @binding(14) var<storage, read_write> cen: array<f32>;
@group(0) @binding(15) var<uniform> par: Par;
@group(0) @binding(16) var<storage, read_write> vcur: array<f32>;
@group(0) @binding(17) var<storage, read> vin: array<f32>;
@group(0) @binding(18) var<storage, read_write> Kout: array<f32>;
@group(0) @binding(19) var<storage, read> fm: array<f32>;
@group(0) @binding(20) var<storage, read_write> X: array<f32>;
@group(0) @binding(21) var<storage, read_write> Y: array<f32>;
@group(0) @binding(22) var<storage, read_write> partial: array<f32>;
@group(0) @binding(23) var<storage, read_write> Out: array<f32>;

fn qlam(q: u32) -> vec4<f32> {
  let a: f32 = 0.5854101966249685;
  let b: f32 = 0.1381966011250105;
  if (q == 0u) { return vec4<f32>(a, b, b, b); }
  if (q == 1u) { return vec4<f32>(b, a, b, b); }
  if (q == 2u) { return vec4<f32>(b, b, a, b); }
  return vec4<f32>(b, b, b, a);
}

// physical gradient of TET10 shape function a at barycentric point l
fn gradn(a: u32, l: vec4<f32>, g0: vec3<f32>, g1: vec3<f32>, g2: vec3<f32>, g3: vec3<f32>) -> vec3<f32> {
  if (a == 0u) { return (4.0 * l.x - 1.0) * g0; }
  if (a == 1u) { return (4.0 * l.y - 1.0) * g1; }
  if (a == 2u) { return (4.0 * l.z - 1.0) * g2; }
  if (a == 3u) { return (4.0 * l.w - 1.0) * g3; }
  if (a == 4u) { return 4.0 * l.y * g0 + 4.0 * l.x * g1; }
  if (a == 5u) { return 4.0 * l.z * g1 + 4.0 * l.y * g2; }
  if (a == 6u) { return 4.0 * l.z * g0 + 4.0 * l.x * g2; }
  if (a == 7u) { return 4.0 * l.w * g0 + 4.0 * l.x * g3; }
  if (a == 8u) { return 4.0 * l.w * g1 + 4.0 * l.y * g3; }
  return 4.0 * l.w * g2 + 4.0 * l.z * g3;
}

@compute @workgroup_size(64)
fn geom(@builtin(global_invocation_id) gid: vec3<u32>) {
  let e = gid.x;
  if (e >= par.nElems) { return; }
  let x0 = vec3<f32>(rest[3u * conn[10u * e]], rest[3u * conn[10u * e] + 1u], rest[3u * conn[10u * e] + 2u]);
  let x1 = vec3<f32>(rest[3u * conn[10u * e + 1u]], rest[3u * conn[10u * e + 1u] + 1u], rest[3u * conn[10u * e + 1u] + 2u]);
  let x2 = vec3<f32>(rest[3u * conn[10u * e + 2u]], rest[3u * conn[10u * e + 2u] + 1u], rest[3u * conn[10u * e + 2u] + 2u]);
  let x3 = vec3<f32>(rest[3u * conn[10u * e + 3u]], rest[3u * conn[10u * e + 3u] + 1u], rest[3u * conn[10u * e + 3u] + 2u]);
  let e1 = x1 - x0; let e2 = x2 - x0; let e3 = x3 - x0;
  // D columns = edges; rows of inverse give grad of lambda_1..3
  let d00 = e1.x; let d01 = e2.x; let d02 = e3.x;
  let d10 = e1.y; let d11 = e2.y; let d12 = e3.y;
  let d20 = e1.z; let d21 = e2.z; let d22 = e3.z;
  let c00 = d11 * d22 - d12 * d21;
  let c01 = -(d10 * d22 - d12 * d20);
  let c02 = d10 * d21 - d11 * d20;
  let det = d00 * c00 + d01 * c01 + d02 * c02;
  vol[e] = det / 6.0;
  // inverse = adj / det; adj = cof^T
  let inv_det = 1.0 / det;
  let c10 = -(d01 * d22 - d02 * d21);
  let c11 = d00 * d22 - d02 * d20;
  let c12 = -(d00 * d21 - d01 * d20);
  let c20 = d01 * d12 - d02 * d11;
  let c21 = -(d00 * d12 - d02 * d10);
  let c22 = d00 * d11 - d01 * d10;
  // inverse row k = (cof column k) / det
  let g1 = vec3<f32>(c00, c10, c20) * inv_det;
  let g2 = vec3<f32>(c01, c11, c21) * inv_det;
  let g3 = vec3<f32>(c02, c12, c22) * inv_det;
  let g0 = -(g1 + g2 + g3);
  let gs = array<vec3<f32>, 4>(g0, g1, g2, g3);
  for (var k = 0u; k < 4u; k++) {
    gl[12u * e + 3u * k] = gs[k].x;
    gl[12u * e + 3u * k + 1u] = gs[k].y;
    gl[12u * e + 3u * k + 2u] = gs[k].z;
  }
}

@compute @workgroup_size(64)
fn massk(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= par.nNodes) { return; }
  var s: f32 = 0.0;
  for (var k = adjStart[i]; k < adjStart[i + 1u]; k++) {
    s = s + vol[adj[k] / 10u];
  }
  mass[i] = par.rho * s / 10.0;
}

@compute @workgroup_size(64)
fn elementForces(@builtin(global_invocation_id) gid: vec3<u32>) {
  let e = gid.x;
  if (e >= par.nElems) { return; }
  let g0 = vec3<f32>(gl[12u * e], gl[12u * e + 1u], gl[12u * e + 2u]);
  let g1 = vec3<f32>(gl[12u * e + 3u], gl[12u * e + 4u], gl[12u * e + 5u]);
  let g2 = vec3<f32>(gl[12u * e + 6u], gl[12u * e + 7u], gl[12u * e + 8u]);
  let g3 = vec3<f32>(gl[12u * e + 9u], gl[12u * e + 10u], gl[12u * e + 11u]);
  let V = vol[e];
  for (var a = 0u; a < 30u; a++) { H[30u * e + a] = 0.0; }
  for (var q = 0u; q < 4u; q++) {
    let l = qlam(q);
    var f = array<f32, 9>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for (var a = 0u; a < 10u; a++) {
      let ga = gradn(a, l, g0, g1, g2, g3);
      let n = conn[10u * e + a];
      let x = vec3<f32>(pos[3u * n], pos[3u * n + 1u], pos[3u * n + 2u]);
      f[0] = f[0] + x.x * ga.x; f[1] = f[1] + x.x * ga.y; f[2] = f[2] + x.x * ga.z;
      f[3] = f[3] + x.y * ga.x; f[4] = f[4] + x.y * ga.y; f[5] = f[5] + x.y * ga.z;
      f[6] = f[6] + x.z * ga.x; f[7] = f[7] + x.z * ga.y; f[8] = f[8] + x.z * ga.z;
    }
    let c00 = f[4] * f[8] - f[5] * f[7];
    let c01 = -(f[3] * f[8] - f[5] * f[6]);
    let c02 = f[3] * f[7] - f[4] * f[6];
    let c10 = -(f[1] * f[8] - f[2] * f[7]);
    let c11 = f[0] * f[8] - f[2] * f[6];
    let c12 = -(f[0] * f[7] - f[1] * f[6]);
    let c20 = f[1] * f[5] - f[2] * f[4];
    let c21 = -(f[0] * f[5] - f[2] * f[3]);
    let c22 = f[0] * f[4] - f[1] * f[3];
    let J = f[0] * c00 + f[1] * c01 + f[2] * c02;
    let lnJ = log(J);
    // F^-T = cof(F) / J
    let fit = array<f32, 9>(c00 / J, c01 / J, c02 / J, c10 / J, c11 / J, c12 / J, c20 / J, c21 / J, c22 / J);
    var P: array<f32, 9>;
    for (var k = 0u; k < 9u; k++) {
      P[k] = par.lameM * (f[k] - fit[k]) + par.lameL * lnJ * fit[k];
    }
    for (var a = 0u; a < 10u; a++) {
      let ga = gradn(a, l, g0, g1, g2, g3);
      let s = -(0.25 * V);
      let hx = P[0] * ga.x + P[1] * ga.y + P[2] * ga.z;
      let hy = P[3] * ga.x + P[4] * ga.y + P[5] * ga.z;
      let hz = P[6] * ga.x + P[7] * ga.y + P[8] * ga.z;
      let idx = 30u * e + 3u * a;
      H[idx] = H[idx] + s * hx;
      H[idx + 1u] = H[idx + 1u] + s * hy;
      H[idx + 2u] = H[idx + 2u] + s * hz;
    }
  }
}

@compute @workgroup_size(64)
fn nodeForces(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= par.nNodes) { return; }
  var f = vec3<f32>(0.0);
  for (var k = adjStart[i]; k < adjStart[i + 1u]; k++) {
    let entry = adj[k];
    f = f + vec3<f32>(H[3u * entry], H[3u * entry + 1u], H[3u * entry + 2u]);
  }
  let m = mass[i];
  f = f + m * vec3<f32>(par.gx, par.gy, par.gz);
  let z = pos[3u * i + 2u];
  if (par.groundOn == 1u && z < par.groundZ) {
    f = f + vec3<f32>(0.0, 0.0, -m * par.groundW2 * (z - par.groundZ));
  }
  F[3u * i] = f.x; F[3u * i + 1u] = f.y; F[3u * i + 2u] = f.z;
}

@compute @workgroup_size(64)
fn power(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= par.nNodes) { return; }
  pw[i] = F[3u * i] * vel[3u * i] + F[3u * i + 1u] * vel[3u * i + 1u] + F[3u * i + 2u] * vel[3u * i + 2u];
}

@compute @workgroup_size(64)
fn integrate(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= par.nNodes) { return; }
  var v = vec3<f32>(vel[3u * i], vel[3u * i + 1u], vel[3u * i + 2u]);
  if (par.reset == 1u) { v = vec3<f32>(0.0); }
  let fi = vec3<f32>(F[3u * i], F[3u * i + 1u], F[3u * i + 2u]);
  let m = mass[i];
  let a = fi / m - par.damp * v;
  let vn = v + par.dt * a;
  let x = vec3<f32>(pos[3u * i], pos[3u * i + 1u], pos[3u * i + 2u]);
  let xn = x + par.dt * vn;
  let r = vec3<f32>(rest[3u * i], rest[3u * i + 1u], rest[3u * i + 2u]);
  let pv = vec3<f32>(pinval[3u * i], pinval[3u * i + 1u], pinval[3u * i + 2u]) + r;
  let mk = vec3<f32>(pinmask[3u * i], pinmask[3u * i + 1u], pinmask[3u * i + 2u]);
  let vf = (vec3<f32>(1.0) - mk) * vn;
  let xf = mk * pv + (vec3<f32>(1.0) - mk) * xn;
  vel[3u * i] = vf.x; vel[3u * i + 1u] = vf.y; vel[3u * i + 2u] = vf.z;
  pos[3u * i] = xf.x; pos[3u * i + 1u] = xf.y; pos[3u * i + 2u] = xf.z;
}

@compute @workgroup_size(64)
fn estats(@builtin(global_invocation_id) gid: vec3<u32>) {
  let e = gid.x;
  if (e >= par.nElems) { return; }
  var X: array<vec3<f32>, 4>;
  for (var a = 0u; a < 4u; a++) {
    let n = conn[10u * e + a];
    X[a] = vec3<f32>(pos[3u * n], pos[3u * n + 1u], pos[3u * n + 2u]);
  }
  let e1 = X[1] - X[0]; let e2 = X[2] - X[0]; let e3 = X[3] - X[0];
  let d00 = e1.x; let d01 = e2.x; let d02 = e3.x;
  let d10 = e1.y; let d11 = e2.y; let d12 = e3.y;
  let d20 = e1.z; let d21 = e2.z; let d22 = e3.z;
  let det = d00 * (d11 * d22 - d12 * d21) - d01 * (d10 * d22 - d12 * d20) + d02 * (d10 * d21 - d11 * d20);
  let V = det / 6.0;
  vcur[e] = V;
  let cc = V * (X[0] + X[1] + X[2] + X[3]) * 0.25;
  cen[3u * e] = cc.x; cen[3u * e + 1u] = cc.y; cen[3u * e + 2u] = cc.z;
}

@compute @workgroup_size(64)
fn elemLin(@builtin(global_invocation_id) gid: vec3<u32>) {
  let e = gid.x;
  if (e >= par.nElems) { return; }
  let g0 = vec3<f32>(gl[12u * e], gl[12u * e + 1u], gl[12u * e + 2u]);
  let g1 = vec3<f32>(gl[12u * e + 3u], gl[12u * e + 4u], gl[12u * e + 5u]);
  let g2 = vec3<f32>(gl[12u * e + 6u], gl[12u * e + 7u], gl[12u * e + 8u]);
  let g3 = vec3<f32>(gl[12u * e + 9u], gl[12u * e + 10u], gl[12u * e + 11u]);
  let V = vol[e];
  for (var a = 0u; a < 30u; a++) { H[30u * e + a] = 0.0; }
  for (var q = 0u; q < 4u; q++) {
    let l = qlam(q);
    var U = array<f32, 9>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for (var a = 0u; a < 10u; a++) {
      let ga = gradn(a, l, g0, g1, g2, g3);
      let n = conn[10u * e + a];
      let v = vec3<f32>(vin[3u * n], vin[3u * n + 1u], vin[3u * n + 2u]);
      U[0] = U[0] + v.x * ga.x; U[1] = U[1] + v.x * ga.y; U[2] = U[2] + v.x * ga.z;
      U[3] = U[3] + v.y * ga.x; U[4] = U[4] + v.y * ga.y; U[5] = U[5] + v.y * ga.z;
      U[6] = U[6] + v.z * ga.x; U[7] = U[7] + v.z * ga.y; U[8] = U[8] + v.z * ga.z;
    }
    let e01 = 0.5 * (U[1] + U[3]); let e02 = 0.5 * (U[2] + U[6]); let e12 = 0.5 * (U[5] + U[7]);
    let tr = U[0] + U[4] + U[8];
    // P = 2 mu eps + lam tr I (infinitesimal strain)
    let P = array<f32, 9>(
      2.0 * par.lameM * U[0] + par.lameL * tr, par.lameM * (U[1] + U[3]), par.lameM * (U[2] + U[6]),
      par.lameM * (U[1] + U[3]), 2.0 * par.lameM * U[4] + par.lameL * tr, par.lameM * (U[5] + U[7]),
      par.lameM * (U[2] + U[6]), par.lameM * (U[5] + U[7]), 2.0 * par.lameM * U[8] + par.lameL * tr);
    for (var a = 0u; a < 10u; a++) {
      let ga = gradn(a, l, g0, g1, g2, g3);
      let s = -(0.25 * V);
      let idx = 30u * e + 3u * a;
      H[idx] = H[idx] + s * (P[0] * ga.x + P[1] * ga.y + P[2] * ga.z);
      H[idx + 1u] = H[idx + 1u] + s * (P[3] * ga.x + P[4] * ga.y + P[5] * ga.z);
      H[idx + 2u] = H[idx + 2u] + s * (P[6] * ga.x + P[7] * ga.y + P[8] * ga.z);
    }
  }
}

@compute @workgroup_size(64)
fn gatherK(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= par.nNodes) { return; }
  var f = vec3<f32>(0.0);
  for (var k = adjStart[i]; k < adjStart[i + 1u]; k++) {
    let entry = adj[k];
    f = f + vec3<f32>(H[3u * entry], H[3u * entry + 1u], H[3u * entry + 2u]);
  }
  // K v = -sum H
  Kout[3u * i] = -f.x; Kout[3u * i + 1u] = -f.y; Kout[3u * i + 2u] = -f.z;
}

// vector kernels over the 3N dofs
@compute @workgroup_size(64)
fn fmK(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  Out[j] = 1.0 - pinmask[j];
}

@compute @workgroup_size(64)
fn mgK(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  let c = j % 3u;
  var g = par.gx;
  if (c == 1u) { g = par.gy; }
  if (c == 2u) { g = par.gz; }
  Out[j] = mass[j / 3u] * g;
}

@compute @workgroup_size(64)
fn vMul(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  Out[j] = X[j] * Y[j];
}

@compute @workgroup_size(64)
fn vSubMask(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  Out[j] = (X[j] - Y[j]) * fm[j];
}

@compute @workgroup_size(64)
fn vMask(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  Out[j] = X[j] * fm[j];
}

@compute @workgroup_size(64)
fn vAxpy(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  Y[j] = Y[j] + par.sc * X[j];
}

@compute @workgroup_size(64)
fn vXpay(@builtin(global_invocation_id) gid: vec3<u32>) {
  let j = gid.x;
  if (j >= 3u * par.nNodes) { return; }
  Y[j] = X[j] + par.sc * Y[j];
}

var<workgroup> sh: array<f32, 64>;
@compute @workgroup_size(64)
fn vDot(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let j = gid.x;
  var v: f32 = 0.0;
  if (j < 3u * par.nNodes) { v = X[j] * Y[j]; }
  sh[lid.x] = v;
  workgroupBarrier();
  var s: u32 = 32u;
  loop {
    if (s == 0u) { break; }
    if (lid.x < s) { sh[lid.x] = sh[lid.x] + sh[lid.x + s]; }
    workgroupBarrier();
    s = s / 2u;
  }
  if (lid.x == 0u) { partial[wid.x] = sh[0]; }
}
`;

// ---------------------------------------------------------------- GPU body
const STORAGE = GPUBufferUsage.STORAGE, COPY_SRC = GPUBufferUsage.COPY_SRC, COPY_DST = GPUBufferUsage.COPY_DST;
const MAP_READ = GPUBufferUsage.MAP_READ, UNIFORM = GPUBufferUsage.UNIFORM;

class Body {
  N: number; E: number; lameL: number; lameM: number; c: number; dtStab: number; rho: number;
  gpu: Gpu; dev: GPUDevice;
  bufs: Record<string, GPUBuffer> = {};
  pipes: Record<string, GPUComputePipeline> = {};
  uni: GPUBuffer;
  par = new Float32Array(16); parU = new Uint32Array(this.par.buffer);
  restHost: Float32Array;
  adjStartHost: Uint32Array;
  nodeCounts: number;

  constructor(gpu: Gpu, mesh: Mesh, E: number, nu: number, rho: number, hmin: number) {
    this.gpu = gpu; this.dev = gpu.device;
    this.N = mesh.pos.length / 3; this.E = mesh.conn.length / 10; this.rho = rho;
    this.lameL = E * nu / ((1 + nu) * (1 - 2 * nu));
    this.lameM = E / (2 * (1 + nu));
    this.c = Math.sqrt((this.lameL + 2 * this.lameM) / rho);
    this.dtStab = SAFETY * hmin / this.c;
    this.restHost = Float32Array.from(mesh.pos);
    const dev = this.dev;
    const mk = (data: ArrayBufferView, usage: number) => {
      const b = dev.createBuffer({ size: Math.max(16, (data.byteLength + 3) & ~3), usage: usage | COPY_DST | COPY_SRC });
      dev.queue.writeBuffer(b, 0, data as Uint8Array<ArrayBuffer>);
      return b;
    };
    const zeros = (nbytes: number, usage = STORAGE) => dev.createBuffer({ size: Math.max(16, nbytes), usage: usage | COPY_DST | COPY_SRC });
    // adjacency (CSR over node -> entry e*10+a)
    const nodeCount = this.N;
    const counts = new Uint32Array(nodeCount + 1);
    for (let t = 0; t < mesh.conn.length; t++) counts[mesh.conn[t] + 1]++;
    for (let i = 0; i < nodeCount; i++) counts[i + 1] += counts[i];
    const fill = counts.slice(0, nodeCount);
    const adj = new Uint32Array(mesh.conn.length);
    for (let t = 0; t < mesh.conn.length; t++) adj[fill[mesh.conn[t]]++] = t;
    this.adjStartHost = counts;
    this.nodeCounts = nodeCount;
    this.bufs.rest = mk(this.restHost, STORAGE);
    this.bufs.conn = mk(mesh.conn, STORAGE);
    this.bufs.gl = zeros(this.E * 12 * 4);
    this.bufs.vol = zeros(this.E * 4);
    this.bufs.adjStart = mk(counts, STORAGE);
    this.bufs.adj = mk(adj, STORAGE);
    this.bufs.mass = zeros(this.N * 4);
    this.bufs.pos = mk(this.restHost, STORAGE);
    this.bufs.H = zeros(this.E * 30 * 4);
    this.bufs.F = zeros(this.N * 12);
    this.bufs.vel = zeros(this.N * 12);
    this.bufs.pinmask = zeros(this.N * 12);
    this.bufs.pinval = zeros(this.N * 12);
    this.bufs.pw = zeros(this.N * 4);
    this.bufs.cen = zeros(this.E * 12);
    this.bufs.Kout = zeros(this.N * 12);
    this.bufs.fm = zeros(this.N * 12);
    this.bufs.up = zeros(this.N * 12);
    this.bufs.Kv = zeros(this.N * 12);
    this.bufs.mg = zeros(this.N * 12);
    this.bufs.rhs = zeros(this.N * 12);
    this.bufs.r = zeros(this.N * 12);
    this.bufs.p = zeros(this.N * 12);
    this.bufs.Ap = zeros(this.N * 12);
    this.bufs.w = zeros(this.N * 12);
    this.bufs.partial = zeros(Math.ceil(3 * this.N / 64) * 4);
    this.bufs.vcur = zeros(this.E * 4);
    this.uni = dev.createBuffer({ size: 64, usage: UNIFORM | COPY_DST });
    this.setPar({ rho });
    const module = dev.createShaderModule({ code: WGSL });
    for (const name of ["geom", "massk", "elementForces", "nodeForces", "power", "integrate", "estats",
      "elemLin", "gatherK", "fmK", "mgK", "vMul", "vSubMask", "vMask", "vAxpy", "vXpay", "vDot"]) {
      this.pipes[name] = dev.createComputePipeline({ layout: "auto", compute: { module, entryPoint: name } });
    }
    this.runKernel("geom", this.E);
    this.runKernel("massk", this.N);
  }

  cur: Record<string, number> = {};
  setPar(p: Partial<Record<string, number>>) {
    const v = { lameL: this.lameL, lameM: this.lameM, dt: 0, damp: 0, gx: 0, gy: 0, gz: 0, groundZ: 0, groundW2: 0, reset: 0, groundOn: 0, nNodes: this.N, nElems: this.E, rho: this.rho, sc: 0, ...this.cur, ...p } as Record<string, number>;
    this.cur = v;
    this.par[0] = v.lameL; this.par[1] = v.lameM; this.par[2] = v.dt; this.par[3] = v.damp;
    this.par[4] = v.gx; this.par[5] = v.gy; this.par[6] = v.gz; this.par[7] = v.groundZ; this.par[8] = v.groundW2;
    this.parU[9] = v.reset; this.parU[10] = v.groundOn; this.parU[11] = v.nNodes; this.parU[12] = v.nElems;
    this.par[13] = v.rho;
    this.par[14] = v.sc;
    this.dev.queue.writeBuffer(this.uni, 0, this.par);
  }

  private bindFor(name: string, list: string[]): GPUBindGroup {
    const pipe = this.pipes[name];
    const layout = pipe.getBindGroupLayout(0);
    const bindingOf: Record<string, number> = { rest: 0, conn: 1, gl: 2, vol: 3, adjStart: 4, adj: 5, mass: 6, pos: 7, H: 8, F: 9, vel: 10, pinmask: 11, pinval: 12, pw: 13, cen: 14, vcur: 16 };
    const entries: GPUBindGroupEntry[] = list.map((n) => ({ binding: bindingOf[n], resource: { buffer: this.bufs[n] } }));
    entries.push({ binding: 15, resource: { buffer: this.uni } });
    return this.dev.createBindGroup({ layout, entries });
  }

  private bgCache = new Map<string, GPUBindGroup>();
  private bg(name: string, list: string[]) {
    const key = name;
    let g = this.bgCache.get(key);
    if (!g) { g = this.bindFor(name, list); this.bgCache.set(key, g); }
    return g;
  }

  /** A pass with explicitly named buffers (vector ops and the linear element kernel). */
  passNamed(enc: GPUCommandEncoder, name: string, map: Record<string, GPUBuffer>, n: number) {
    const pipe = this.pipes[name];
    const idx: Record<string, number> = { rest: 0, conn: 1, gl: 2, vol: 3, adjStart: 4, adj: 5, mass: 6, pos: 7, H: 8, F: 9, vel: 10, pinmask: 11, pinval: 12, pw: 13, cen: 14, vcur: 16, vin: 17, Kout: 18, fm: 19, X: 20, Y: 21, partial: 22, Out: 23 };
    const entries: GPUBindGroupEntry[] = Object.entries(map).map(([k, b]) => ({ binding: idx[k], resource: { buffer: b } }));
    entries.push({ binding: 15, resource: { buffer: this.uni } });
    const bg = this.dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries });
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(n / 64));
    pass.end();
  }

  passFor(enc: GPUCommandEncoder, name: string, list: string[], n: number) {
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipes[name]);
    pass.setBindGroup(0, this.bg(name, list));
    pass.dispatchWorkgroups(Math.ceil(n / 64));
    pass.end();
  }

  runKernel(name: string, n: number) {
    const lists: Record<string, string[]> = {
      geom: ["rest", "conn", "gl", "vol"],
      massk: ["adjStart", "adj", "vol", "mass"],
      elementForces: ["conn", "gl", "vol", "pos", "H"],
      nodeForces: ["adjStart", "adj", "H", "mass", "pos", "F"],
      power: ["F", "vel", "pw"],
      integrate: ["rest", "mass", "F", "vel", "pos", "pinmask", "pinval"],
      estats: ["conn", "pos", "vcur", "cen"],
    };
    const enc = this.dev.createCommandEncoder();
    this.passFor(enc, name, lists[name], n);
    this.dev.queue.submit([enc.finish()]);
  }

  encodeStep(enc: GPUCommandEncoder) {
    this.passFor(enc, "elementForces", ["conn", "gl", "vol", "pos", "H"], this.E);
    this.passFor(enc, "nodeForces", ["adjStart", "adj", "H", "mass", "pos", "F"], this.N);
  }

  encodeIntegrate(enc: GPUCommandEncoder) {
    this.passFor(enc, "integrate", ["rest", "mass", "F", "vel", "pos", "pinmask", "pinval"], this.N);
  }

  async readF32(buf: GPUBuffer, count: number): Promise<Float32Array> {
    const staging = this.dev.createBuffer({ size: count * 4, usage: MAP_READ | COPY_DST });
    const enc = this.dev.createCommandEncoder();
    enc.copyBufferToBuffer(buf, 0, staging, 0, count * 4);
    this.dev.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }

  writeF32(buf: GPUBuffer, data: Float32Array) {
    this.dev.queue.writeBuffer(buf, 0, data as Float32Array<ArrayBuffer>);
  }

  setPins(mask: Float32Array, val: Float32Array) {
    this.writeF32(this.bufs.pinmask, mask);
    this.writeF32(this.bufs.pinval, val);
    // pinned nodes start at their prescribed positions
    const r = this.restHost;
    const p = new Float32Array(r.length);
    for (let i = 0; i < p.length; i++) p[i] = mask[i] > 0.5 ? r[i] + val[i] : r[i];
    this.writeF32(this.bufs.pos, p);
  }

  /** Volume (signed sum) and volume-weighted centroid from the current positions. */
  async stats(): Promise<{ vol: number; cen: [number, number, number] }> {
    this.runKernel("estats", this.E);
    const v = await this.readF32(this.bufs.vcur, this.E);
    const c = await this.readF32(this.bufs.cen, this.E * 3);
    let vol = 0; for (let e = 0; e < this.E; e++) vol += v[e];
    let cx = 0, cy = 0, cz = 0;
    for (let e = 0; e < this.E; e++) { cx += c[3 * e]; cy += c[3 * e + 1]; cz += c[3 * e + 2]; }
    return { vol, cen: [cx / vol, cy / vol, cz / vol] };
  }

  async positions(): Promise<Float64Array> {
    return Float64Array.from(await this.readF32(this.bufs.pos, this.N * 3));
  }
}

// ---------------------------------------------------------------- driver
const sumF = (a: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; };

async function main() {
  const [verb, inPath, outPath] = Deno.args;
  const inp = JSON.parse(Deno.readTextFileSync(inPath));
  const gpu = await initDevice();
  const out = await VERBS[verb](gpu, inp);
  Deno.writeTextFileSync(outPath, JSON.stringify(out));
  console.log(JSON.stringify(out));
  gpu.device.destroy();
}

function boxGrid(size: number[], cells?: number[]) {
  const [L, w, h] = size;
  if (cells) return { nx: cells[0], ny: cells[1], nz: cells[2], dx: L / cells[0], dy: w / cells[1], dz: h / cells[2] };
  const es = Math.min(w, h) / ELEM_PER_H;
  const nx = Math.max(2, Math.round(L / es));
  const ny = 2 * Math.max(1, Math.round(w / (2 * es)));
  const nz = 2 * Math.max(1, Math.round(h / (2 * es)));
  return { nx, ny, nz, dx: L / nx, dy: w / ny, dz: h / nz };
}

async function makeBox(gpu: Gpu, inp: any, cells?: number[]) {
  const g = boxGrid(inp.size, cells);
  const mesh = buildMesh(g.nx, g.ny, g.nz, g.dx, g.dy, g.dz);
  const hmin = Math.min(g.dx, g.dy, g.dz);
  const B = new Body(gpu, mesh, inp.E, inp.nu, inp.density, hmin);
  return { B, g, mesh };
}

function x0Mask(B: Body): Float32Array {
  const m = new Float32Array(B.N * 3);
  for (let i = 0; i < B.N; i++) if (Math.abs(B.restHost[3 * i]) < 1e-9) { m[3 * i] = m[3 * i + 1] = m[3 * i + 2] = 1; }
  return m;
}

function tipNode(mesh: Mesh, g: { nx: number; ny: number; nz: number }) {
  const gi = g.nx + (g.nx + 1) * (g.ny / 2 + (g.ny + 1) * (g.nz / 2));
  return mesh.nodeOfGrid[gi];
}

const gravityOf = (inp: any): number[] => inp.gravity ?? [0, 0, -9.81];

const VERBS: Record<string, (gpu: Gpu, inp: any) => Promise<Record<string, unknown>>> = {
  async static(gpu, inp) {
    const { B, g, mesh } = await makeBox(gpu, inp);
    B.setPins(x0Mask(B), new Float32Array(B.N * 3));
    const grav = gravityOf(inp);
    const L = inp.size[0];
    await linearStatic(B, grav);
    const p = await B.positions();
    const t = tipNode(mesh, g);
    const gn = Math.hypot(grav[0], grav[1], grav[2]);
    const d = ((p[3 * t] - B.restHost[3 * t]) * grav[0] + (p[3 * t + 1] - B.restHost[3 * t + 1]) * grav[1] + (p[3 * t + 2] - B.restHost[3 * t + 2]) * grav[2]) / gn;
    console.log(`static: cells ${g.nx}x${g.ny}x${g.nz}, nodes ${B.N}, tets ${B.E}`);
    return { tipDeflection: d };
  },
  async modal(gpu, inp) {
    const { B, g, mesh } = await makeBox(gpu, inp);
    const [L, w, h] = inp.size;
    const E = inp.E, rho = inp.density;
    B.setPins(x0Mask(B), new Float32Array(B.N * 3));
    const comp = w < h ? 1 : 2;
    const Iz = comp === 2 ? w * h ** 3 / 12 : h * w ** 3 / 12;
    const A = w * h;
    const fTh = 1.875 ** 2 / (2 * Math.PI) * Math.sqrt(E * Iz / (rho * A * L ** 4));
    const init = new Float32Array(B.N * 3);
    for (let i = 0; i < B.N; i++) {
      const x = B.restHost[3 * i];
      const xi = Math.min(1, Math.max(0, x / L));
      for (let c = 0; c < 3; c++) init[3 * i + c] = B.restHost[3 * i + c];
      init[3 * i + comp] += 0.01 * L * (3 * xi * xi - xi * xi * xi);
    }
    B.writeF32(B.bufs.pos, init);
    const dt = B.dtStab;
    B.setPar({ lameL: B.lameL, lameM: B.lameM, dt, damp: 0, reset: 0 });
    const nsteps = Math.ceil(6 / fTh / dt);
    const t = tipNode(mesh, g);
    const rec = B.dev.createBuffer({ size: nsteps * 4, usage: STORAGE | COPY_DST | COPY_SRC });
    for (let s0 = 0; s0 < nsteps; s0 += CHUNK) {
      const enc = B.dev.createCommandEncoder();
      for (let s = s0; s < Math.min(nsteps, s0 + CHUNK); s++) {
        B.encodeStep(enc);
        B.encodeIntegrate(enc);
        enc.copyBufferToBuffer(B.bufs.pos, (3 * t + comp) * 4, rec, s * 4, 4);
      }
      B.dev.queue.submit([enc.finish()]);
    }
    const raw = await B.readF32(rec, nsteps);
    const restT = B.restHost[3 * t + comp];
    const r = Array.from(raw, (v) => v - restT);
    let amp = 0;
    for (let s = 0; s < nsteps; s++) amp = Math.max(amp, Math.abs(r[s]));
    const hyst = 0.3 * amp;
    const ts: number[] = [];
    let low = false;
    for (let s = 1; s < nsteps; s++) {
      if (r[s] < -hyst) low = true;
      if (low && r[s - 1] < 0 && r[s] >= 0) {
        const frac = -r[s - 1] / (r[s] - r[s - 1]);
        ts.push((s - 1 + frac) * dt);
        low = false;
      }
    }
    if (ts.length < 3) return { frequencyHz: NaN };
    const T = (ts[ts.length - 1] - ts[0]) / (ts.length - 1);
    console.log(`modal: theory(min I) ${fTh.toFixed(4)} Hz, crossings ${ts.length}, steps ${nsteps}`);
    return { frequencyHz: 1 / T };
  },
  async stretch(gpu, inp) {
    const { B, g, mesh } = await makeBox(gpu, inp);
    const [L, w, h] = inp.size;
    const eps = Number(inp.strain);
    const mask = new Float32Array(B.N * 3), val = new Float32Array(B.N * 3);
    const R = B.restHost;
    const tolL = 1e-6 * L, tolW = 1e-6 * w, tolH = 1e-6 * h;
    for (let i = 0; i < B.N; i++) {
      const x = R[3 * i];
      if (Math.abs(x) < tolL) mask[3 * i] = 1;
      if (Math.abs(x - L) < tolL) { mask[3 * i] = 1; val[3 * i] = eps * L; }
      // gauge: remove rigid y/z translation and rotation about x (consistent with the uniform state)
      if (Math.abs(x) < tolL && Math.abs(R[3 * i + 1]) < tolW && Math.abs(R[3 * i + 2]) < tolH) { mask[3 * i + 1] = 1; mask[3 * i + 2] = 1; }
      if (Math.abs(x) < tolL && Math.abs(R[3 * i + 1] - w) < tolW && Math.abs(R[3 * i + 2]) < tolH) mask[3 * i + 2] = 1;
    }
    B.setPins(mask, val);
    await linearStatic(B, [0, 0, 0]);
    const p = await B.positions();
    let ymin = Infinity, ymax = -Infinity, zmin = Infinity, zmax = -Infinity;
    for (let i = 0; i < B.N; i++) {
      ymin = Math.min(ymin, p[3 * i + 1]); ymax = Math.max(ymax, p[3 * i + 1]);
      zmin = Math.min(zmin, p[3 * i + 2]); zmax = Math.max(zmax, p[3 * i + 2]);
    }
    const lat = (ymax - ymin) / w - 1, latZ = (zmax - zmin) / h - 1;
    const enc = B.dev.createCommandEncoder();
    B.encodeStep(enc);
    B.dev.queue.submit([enc.finish()]);
    const F = await B.readF32(B.bufs.F, B.N * 3);
    let fx = 0;
    for (let i = 0; i < B.N; i++) if (Math.abs(B.restHost[3 * i]) < tolL) fx += F[3 * i];
    const stress = fx / (w * h);
    console.log(`stretch: cells ${g.nx}x${g.ny}x${g.nz}`);
    return { lateralStrain: 0.5 * (lat + latZ), axialStress: stress };
  },
  async dynamic(gpu, inp) {
    const { B, mesh } = await makeBox(gpu, inp, inp.cells);
    B.setPins(x0Mask(B), new Float32Array(B.N * 3));
    await runDynamic(B, inp, null);
    const p = await B.positions();
    return { positions: Array.from(p.slice(0, 3 * mesh.nv)) };
  },
  async label(gpu, inp) {
    const [ni, nj, nk] = inp.dims;
    const [sx, sy, sz] = inp.spacing;
    const raw = Deno.readFileSync(inp.labels);
    if (raw.length !== ni * nj * nk) throw new Error("label size mismatch");
    const active = new Uint8Array(ni * nj * nk);
    for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
      active[i + ni * (j + nj * k)] = raw[i + ni * (j + nj * k)] === 1 ? 1 : 0;
    }
    const mesh = buildMesh(ni, nj, nk, sx, sy, sz, active);
    const hmin = Math.min(sx, sy, sz);
    const B = new Body(gpu, mesh, inp.E, inp.nu, inp.density, hmin);
    B.setPins(new Float32Array(B.N * 3), new Float32Array(B.N * 3));
    const vol0 = (await B.stats()).vol;
    const gmag = Math.hypot(...gravityOf(inp));
    // penalty contact frequency: stiff enough that impact penetration stays well under a tenth of a voxel
    const wc = Math.max(3 * Math.sqrt(10 * Math.max(gmag, 1e-9) / hmin), 2000);
    await runDynamic(B, inp, { groundZ: Number(inp.groundZ), w2: wc * wc });
    const st = await B.stats();
    const p = await B.positions();
    let minZ = Infinity;
    for (let i = 0; i < B.N; i++) minZ = Math.min(minZ, p[3 * i + 2]);
    return { volume0: vol0, volume1: st.vol, minZ, centroid: st.cen, nodes: mesh.nv, tets: B.E };
  },
};

// ---- linear (infinitesimal-strain tangent) static solve, matrix-free CG in WGSL ----
// Equilibrium K u = m g on the free dofs with prescribed pins (u_p): u = u_p + w,
// K_ff w = (m g - K u_p)_f. K v = -sum H of the linear element stress (elemLin + gatherK).
function kmul(B: Body, src: GPUBuffer, dst: GPUBuffer) {
  const enc = B.dev.createCommandEncoder();
  const b = B.bufs;
  B.passNamed(enc, "elemLin", { conn: b.conn, gl: b.gl, vol: b.vol, H: b.H, vin: src }, B.E);
  B.passNamed(enc, "gatherK", { adjStart: b.adjStart, adj: b.adj, H: b.H, Kout: b.Kout }, B.N);
  B.passNamed(enc, "vMask", { X: b.Kout, fm: b.fm, Out: dst }, 3 * B.N);
  B.dev.queue.submit([enc.finish()]);
}

async function dotGpu(B: Body, x: GPUBuffer, y: GPUBuffer): Promise<number> {
  const enc = B.dev.createCommandEncoder();
  B.passNamed(enc, "vDot", { X: x, Y: y, partial: B.bufs.partial }, 3 * B.N);
  B.dev.queue.submit([enc.finish()]);
  const groups = Math.ceil((3 * B.N) / 64);
  const part = await B.readF32(B.bufs.partial, groups);
  let sum = 0;
  for (let i = 0; i < groups; i++) sum += part[i];
  return sum;
}

function vec(B: Body, name: string, map: Record<string, GPUBuffer>, sc?: number) {
  if (sc !== undefined) B.setPar({ sc });
  const enc = B.dev.createCommandEncoder();
  B.passNamed(enc, name, map, 3 * B.N);
  B.dev.queue.submit([enc.finish()]);
}

async function linearStatic(B: Body, grav: number[], cgRel = 1e-10, cgMax = 20000): Promise<void> {
  const b = B.bufs;
  B.setPar({ gx: grav[0], gy: grav[1], gz: grav[2] });
  vec(B, "fmK", { pinmask: b.pinmask, Out: b.fm });
  vec(B, "mgK", { mass: b.mass, Out: b.mg });
  vec(B, "vMul", { X: b.pinval, Y: b.pinmask, Out: b.up });
  kmul(B, b.up, b.Kv);
  vec(B, "vSubMask", { X: b.mg, Y: b.Kv, Out: b.rhs, fm: b.fm });
  vec(B, "vMask", { X: b.rhs, fm: b.fm, Out: b.r });
  vec(B, "vMask", { X: b.r, fm: b.fm, Out: b.p });
  let rr = await dotGpu(B, b.r, b.r);
  const rhsN = Math.sqrt(rr);
  let k = 0;
  for (k = 0; k < cgMax && rr > 0; k++) {
    kmul(B, b.p, b.Ap);
    const pAp = await dotGpu(B, b.p, b.Ap);
    const alpha = rr / pAp;
    vec(B, "vAxpy", { X: b.p, Y: b.w }, alpha);
    vec(B, "vAxpy", { X: b.Ap, Y: b.r }, -alpha);
    const rrNew = await dotGpu(B, b.r, b.r);
    if (Math.sqrt(rrNew) <= cgRel * Math.max(rhsN, 1e-300)) break;
    vec(B, "vXpay", { X: b.r, Y: b.p }, rrNew / rr);
    rr = rrNew;
  }
  // u = up + w ; positions = rest + u
  vec(B, "vAxpy", { X: b.up, Y: b.w }, 1);
  const enc = B.dev.createCommandEncoder();
  enc.copyBufferToBuffer(b.rest, 0, b.pos, 0, 3 * B.N * 4);
  B.dev.queue.submit([enc.finish()]);
  vec(B, "vAxpy", { X: b.w, Y: b.pos }, 1);
  console.log(`  linear CG: ${k + 1} iterations, rhs ${rhsN.toExponential(3)}`);
}

async function runDynamic(B: Body, inp: any, ground: { groundZ: number; w2: number } | null) {
  const dtIn = Number(inp.dt), steps = Number(inp.steps), damp = Number(inp.damping ?? 0);
  const g = gravityOf(inp);
  let nsub = Math.max(1, Math.ceil(dtIn / B.dtStab));
  let dt = dtIn / nsub;
  let gz = 0, gw2 = 0, gon = 0;
  if (ground) {
    gon = 1; gz = ground.groundZ; gw2 = ground.w2;
    if (gw2 > 0) dt = Math.min(dt, 0.1 / Math.sqrt(gw2));
    nsub = Math.ceil(dtIn / dt);
    dt = dtIn / nsub;
  }
  B.setPar({ lameL: B.lameL, lameM: B.lameM, dt, damp, gx: g[0], gy: g[1], gz: g[2], groundZ: gz, groundW2: gw2, groundOn: gon, reset: 0 });
  const total = steps * nsub;
  for (let s0 = 0; s0 < total; s0 += CHUNK) {
    const enc = B.dev.createCommandEncoder();
    for (let s = s0; s < Math.min(total, s0 + CHUNK); s++) {
      B.encodeStep(enc);
      B.encodeIntegrate(enc);
    }
    B.dev.queue.submit([enc.finish()]);
  }
  console.log(`run: substeps ${nsub}, dt ${dt.toExponential(3)}, total steps ${steps * nsub}`);
}

if (import.meta.main) await main();
