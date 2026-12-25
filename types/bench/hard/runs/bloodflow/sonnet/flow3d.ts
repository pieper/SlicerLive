// Steady duct flow by a D3Q19 lattice Boltzmann method (TRT collision, half-way bounce-back, body force)
// running in WGSL compute shaders. The duct is uniform along its axis, so (when the mask really is
// uniform) a thin periodic slab is solved and replicated.
import { initDevice } from "../../../../../../render/device.ts";

const C: number[][] = [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],
  [1,1,0],[-1,-1,0],[1,-1,0],[-1,1,0],[1,0,1],[-1,0,-1],[1,0,-1],[-1,0,1],[0,1,1],[0,-1,-1],[0,1,-1],[0,-1,1]];
const W = [1/3, ...Array(6).fill(1/18), ...Array(12).fill(1/36)];
const OPP = C.map((c) => C.findIndex((d) => d[0] === -c[0] && d[1] === -c[1] && d[2] === -c[2]));

const SHADER = /* wgsl */ `
struct P { nx:u32, ny:u32, nz:u32, n:u32, wp:f32, wm:f32, ax:f32, ay:f32, az:f32, pad0:f32, pad1:f32, pad2:f32 };
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@group(0) @binding(2) var<storage, read> solid: array<u32>;
@group(0) @binding(3) var<storage, read_write> uax: array<f32>;
@group(0) @binding(4) var<uniform> p: P;
@group(0) @binding(5) var<storage, read> lnk: array<f32>;
const CX = array<i32,19>(0,1,-1,0,0,0,0,1,-1,1,-1,1,-1,1,-1,0,0,0,0);
const CY = array<i32,19>(0,0,0,1,-1,0,0,1,-1,-1,1,0,0,0,0,1,-1,1,-1);
const CZ = array<i32,19>(0,0,0,0,0,1,-1,0,0,0,0,1,-1,-1,1,1,-1,-1,1);
const OP = array<u32,19>(${OPP.join(",")}u);
const WT = array<f32,19>(${W.map((w) => w.toFixed(9)).join(",")});
@compute @workgroup_size(64)
fn step(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x + gid.y * 65535u * 64u;
  if (idx >= p.n) { return; }
  let x = i32(idx % p.nx); let y = i32((idx / p.nx) % p.ny); let z = i32(idx / (p.nx * p.ny));
  if (solid[idx] != 0u) { uax[idx] = 0.0; return; }
  var f: array<f32,19>;
  for (var q = 0u; q < 19u; q++) {
    var xs = x - CX[q]; var ys = y - CY[q]; var zs = z - CZ[q];
    zs = (zs + i32(p.nz)) % i32(p.nz);
    var wall = false;
    if (xs < 0 || ys < 0 || xs >= i32(p.nx) || ys >= i32(p.ny)) { wall = true; }
    else {
      let sidx = u32(xs) + p.nx * (u32(ys) + p.ny * u32(zs));
      if (solid[sidx] != 0u) { wall = true; } else { f[q] = fin[q * p.n + sidx]; }
    }
    if (wall) {
      let o = OP[q];
      let l = lnk[q * p.n + idx];
      // node on the far side of x (x + c_q), used by the linear interpolation
      var xf = x + CX[q]; var yf = y + CY[q]; var zf = (z + CZ[q] + i32(p.nz)) % i32(p.nz);
      var ok = !(xf < 0 || yf < 0 || xf >= i32(p.nx) || yf >= i32(p.ny));
      var fidx = 0u;
      if (ok) { fidx = u32(xf) + p.nx * (u32(yf) + p.ny * u32(zf)); if (solid[fidx] != 0u) { ok = false; } }
      let fb = fin[o * p.n + idx];
      if (l < 0.5) {
        if (ok) { f[q] = 2.0*l*fb + (1.0 - 2.0*l)*fin[o * p.n + fidx]; } else { f[q] = fb; }
      } else {
        f[q] = fb/(2.0*l) + (2.0*l - 1.0)/(2.0*l)*fin[q * p.n + idx];
      }
    }
  }
  var rho = 0.0; var jx = 0.0; var jy = 0.0; var jz = 0.0;
  for (var q = 0u; q < 19u; q++) { rho += f[q]; jx += f[q]*f32(CX[q]); jy += f[q]*f32(CY[q]); jz += f[q]*f32(CZ[q]); }
  let ux = (jx + 0.5*p.ax*rho)/rho; let uy = (jy + 0.5*p.ay*rho)/rho; let uz = (jz + 0.5*p.az*rho)/rho;
  // axial component stored: whichever axis the force is on (slab is always along z)
  uax[idx] = uz;
  let usq = ux*ux + uy*uy + uz*uz;
  var feq: array<f32,19>; var fo: array<f32,19>;
  for (var q = 0u; q < 19u; q++) {
    let cu = f32(CX[q])*ux + f32(CY[q])*uy + f32(CZ[q])*uz;
    feq[q] = WT[q]*rho*(1.0 + 3.0*cu + 4.5*cu*cu - 1.5*usq);
  }
  for (var q = 0u; q < 19u; q++) {
    let o = OP[q];
    let fs = 0.5*(f[q]+f[o]); let fa = 0.5*(f[q]-f[o]);
    let es = 0.5*(feq[q]+feq[o]); let ea = 0.5*(feq[q]-feq[o]);
    let cx = f32(CX[q]); let cy = f32(CY[q]); let cz = f32(CZ[q]);
    let ca = cx*p.ax + cy*p.ay + cz*p.az; let cu = cx*ux + cy*uy + cz*uz;
    let ua = ux*p.ax + uy*p.ay + uz*p.az;
    let odd = 3.0*ca;                       // odd in c
    let even = -3.0*ua + 9.0*cu*ca;         // even in c
    let force = WT[q]*(rho)*((1.0 - 0.5*p.wm)*odd + (1.0 - 0.5*p.wp)*even);
    fo[q] = f[q] - p.wp*(fs - es) - p.wm*(fa - ea) + force;
  }
  for (var q = 0u; q < 19u; q++) { fout[q * p.n + idx] = fo[q]; }
}
`;

function permute(src: Uint8Array, dims: number[], perm: number[]): { data: Uint8Array; dims: number[] } {
  // new axis a takes old axis perm[a]
  const nd = perm.map((p) => dims[p]);
  const out = new Uint8Array(src.length);
  const os = [1, dims[0], dims[0] * dims[1]];
  for (let k = 0; k < nd[2]; k++) for (let j = 0; j < nd[1]; j++) for (let i = 0; i < nd[0]; i++) {
    const nc = [i, j, k]; const oc = [0, 0, 0]; for (let a = 0; a < 3; a++) oc[perm[a]] = nc[a];
    out[i + nd[0] * (j + nd[1] * k)] = src[oc[0] * os[0] + oc[1] * os[1] + oc[2] * os[2]];
  }
  return { data: out, dims: nd };
}
function unpermute(src: Float32Array, nd: number[], perm: number[], dims: number[]): Float32Array {
  const out = new Float32Array(src.length);
  const os = [1, dims[0], dims[0] * dims[1]];
  for (let k = 0; k < nd[2]; k++) for (let j = 0; j < nd[1]; j++) for (let i = 0; i < nd[0]; i++) {
    const nc = [i, j, k]; const oc = [0, 0, 0]; for (let a = 0; a < 3; a++) oc[perm[a]] = nc[a];
    out[oc[0] * os[0] + oc[1] * os[1] + oc[2] * os[2]] = src[i + nd[0] * (j + nd[1] * k)];
  }
  return out;
}

export async function flow3d(inp: any, outPath: string) {
  const t0 = performance.now();
  const dx: number = inp.voxel, mu: number = inp.viscosity, rho: number = inp.density, G: number = inp.bodyForce;
  const axisIdx = { i: 0, j: 1, k: 2 }[(inp.axis ?? "k") as "i" | "j" | "k"];
  const raw = Deno.readFileSync(inp.mask.raw);
  const dims0: number[] = inp.mask.dims;
  const perm = axisIdx === 2 ? [0, 1, 2] : axisIdx === 1 ? [0, 2, 1] : [1, 2, 0];
  let mask = new Uint8Array(raw.buffer, raw.byteOffset, dims0[0] * dims0[1] * dims0[2]);
  let dims = dims0;
  if (axisIdx !== 2) { const r = permute(mask, dims0, perm); mask = r.data; dims = r.dims; }
  const [nx, ny, nzFull] = dims;
  const slab = nx * ny;
  // uniform along axis?
  let uniform = true;
  for (let k = 1; k < nzFull && uniform; k++) for (let s = 0; s < slab; s++) if (mask[k * slab + s] !== mask[s]) { uniform = false; break; }
  const nz = uniform ? Math.min(nzFull, 4) : nzFull;
  const n_ = slab * nz;
  const sol = new Uint32Array(slab * nz);
  let fluid = 0;
  for (let i = 0; i < sol.length; i++) { sol[i] = mask[i] ? 0 : 1; if (mask[i]) fluid++; }
  // characteristic scales
  const area = fluid / nz * dx * dx;
  const Rest = Math.sqrt(area / Math.PI);
  const uEst = G * Rest * Rest / (4 * mu);            // mm/s, circle estimate
  let nuL = Math.min(0.2, 0.04 * mu / rho / (uEst * dx));
  nuL = Math.max(nuL, 0.01);
  const dt = nuL * dx * dx / (mu / rho);              // s per lattice step
  const aL = (G / rho) * dt * dt / dx;                // lattice acceleration
  const tauP = 3 * nuL + 0.5; const wp = 1 / tauP;
  const tauM = 0.5 + (3 / 16) / (tauP - 0.5); const wm = 1 / tauM;

  // sub-voxel wall distances from the 0.5 contour of the blurred mask
  const lnkArr = new Float32Array(19 * n_);
  {
    const sg = 0.8, rad = 3, ker: number[] = []; let ks = 0;
    for (let i = -rad; i <= rad; i++) { const v = Math.exp(-i * i / (2 * sg * sg)); ker.push(v); ks += v; }
    for (let i = 0; i < ker.length; i++) ker[i] /= ks;
    const PD = 4, mx = nx + 2 * PD, my = ny + 2 * PD, ms = mx * my;
    let a = new Float32Array(ms * nz);
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) a[(i + PD) + mx * ((j + PD) + my * k)] = 1 - sol[i + nx * (j + ny * k)];
    for (let ax = 0; ax < 3; ax++) {
      const dd = [mx, my, nz], b = new Float32Array(a.length);
      for (let k = 0; k < nz; k++) for (let j = 0; j < my; j++) for (let i = 0; i < mx; i++) {
        const c = [i, j, k]; let acc = 0;
        for (let t = -rad; t <= rad; t++) {
          let cc = c[ax] + t;
          if (ax === 2) cc = ((cc % nz) + nz) % nz;
          else if (cc < 0 || cc >= dd[ax]) continue;
          const ci = [i, j, k]; ci[ax] = cc; acc += ker[t + rad] * a[ci[0] + mx * (ci[1] + my * ci[2])];
        }
        b[i + mx * (j + my * k)] = acc;
      }
      a = b;
    }
    const phi = (i: number, j: number, k: number) => {
      const ii = i + PD, jj = j + PD;
      if (ii < 0 || jj < 0 || ii >= mx || jj >= my) return -0.5;
      return a[ii + mx * (jj + my * ((k + nz) % nz))] - 0.5;
    };
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const idx = i + nx * (j + ny * k); if (sol[idx]) continue;
      const p0 = phi(i, j, k);
      for (let q = 1; q < 19; q++) {
        const xs = i - C[q][0], ys = j - C[q][1], zs = k - C[q][2];
        const outside = xs < 0 || ys < 0 || xs >= nx || ys >= ny;
        const sIdx = outside ? -1 : xs + nx * (ys + ny * ((zs + nz) % nz));
        if (!outside && !sol[sIdx]) continue;
        const p1 = phi(xs, ys, zs);
        let l = 0.5;
        if (p0 > 0 && p1 < 0) l = p0 / (p0 - p1); else if (p0 > 0) l = 1;
        lnkArr[q * n_ + idx] = Math.min(1, Math.max(0.05, l));
      }
    }
  }
  const gpu = await initDevice(); const dev = gpu.device;
  const n = slab * nz;
  const mkBuf = (size: number, usage: number) => dev.createBuffer({ size, usage });
  const S = GPUBufferUsage.STORAGE, CD = GPUBufferUsage.COPY_DST, CS = GPUBufferUsage.COPY_SRC;
  const fA = mkBuf(19 * n * 4, S | CD | CS), fB = mkBuf(19 * n * 4, S | CD | CS);
  const solB = mkBuf(n * 4, S | CD), uB = mkBuf(n * 4, S | CS), rd = mkBuf(n * 4, CD | GPUBufferUsage.MAP_READ);
  const par = mkBuf(48, GPUBufferUsage.UNIFORM | CD);
  const lnkB = mkBuf(19 * n * 4, S | CD); dev.queue.writeBuffer(lnkB, 0, lnkArr);
  dev.queue.writeBuffer(solB, 0, sol);
  const f0 = new Float32Array(19 * n);
  for (let q = 0; q < 19; q++) f0.fill(W[q], q * n, (q + 1) * n);
  dev.queue.writeBuffer(fA, 0, f0); dev.queue.writeBuffer(fB, 0, f0);
  const pu = new ArrayBuffer(48), dv = new DataView(pu);
  dv.setUint32(0, nx, true); dv.setUint32(4, ny, true); dv.setUint32(8, nz, true); dv.setUint32(12, n, true);
  dv.setFloat32(16, wp, true); dv.setFloat32(20, wm, true); dv.setFloat32(24, 0, true); dv.setFloat32(28, 0, true); dv.setFloat32(32, aL, true);
  dev.queue.writeBuffer(par, 0, pu);
  const mod = dev.createShaderModule({ code: SHADER });
  const pipe = await dev.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint: "step" } });
  const mkBind = (a: GPUBuffer, b: GPUBuffer) => dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: a } }, { binding: 1, resource: { buffer: b } }, { binding: 2, resource: { buffer: solB } },
    { binding: 3, resource: { buffer: uB } }, { binding: 4, resource: { buffer: par } }, { binding: 5, resource: { buffer: lnkB } }] });
  const bgs = [mkBind(fA, fB), mkBind(fB, fA)];
  const groups = Math.ceil(n / 64); const gx = Math.min(groups, 65535), gy = Math.ceil(groups / 65535);
  if (gy > 1) { /* linearisation in shader uses 65535*64 stride */ }
  const readU = async (): Promise<Float32Array> => {
    const enc = dev.createCommandEncoder(); enc.copyBufferToBuffer(uB, 0, rd, 0, n * 4); dev.queue.submit([enc.finish()]);
    await rd.mapAsync(GPUMapMode.READ); const r = new Float32Array(rd.getMappedRange().slice(0)); rd.unmap(); return r;
  };
  const sumU = (u: Float32Array) => { let s = 0; for (let i = 0; i < n; i++) s += u[i]; return s; };
  const chunk = Math.max(100, Math.round(Rest / dx * Rest / dx / nuL / 4));
  let step = 0, prev = 0, conv = 0; const maxSteps = 400000;
  const deadline = performance.now() + 9 * 60 * 1000;
  while (step < maxSteps) {
    const enc = dev.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    for (let s = 0; s < chunk; s++) { pass.setBindGroup(0, bgs[(step + s) & 1]); pass.dispatchWorkgroups(gx, gy); }
    pass.end(); dev.queue.submit([enc.finish()]); step += chunk;
    const tot = sumU(await readU());
    const rel = Math.abs(tot - prev) / Math.max(Math.abs(tot), 1e-30); prev = tot;
    if (rel < 3e-6 && step > 2 * chunk) { conv = rel; break; }
    if (performance.now() > deadline) break;
  }
  const uL = await readU();
  const vel = new Float32Array(slab * nzFull);
  const scale = dx / dt;
  let maxV = 0, qsum = 0;
  for (let k = 0; k < nzFull; k++) {
    const ks = uniform ? 0 : k;
    for (let s = 0; s < slab; s++) { const v = uL[ks * slab + s] * scale; vel[k * slab + s] = v; if (v > maxV) maxV = v; }
  }
  for (let k = 0; k < nz; k++) for (let s = 0; s < slab; s++) qsum += uL[k * slab + s] * scale;
  const flowRate = (qsum / nz) * dx * dx;
  const velOut = axisIdx === 2 ? vel : unpermute(vel, dims, perm, dims0);
  const absOut = outPath.startsWith("/") ? outPath : Deno.cwd() + "/" + outPath;
  const velPath = absOut + ".velocity.f32";
  Deno.writeFileSync(velPath, new Uint8Array(velOut.buffer));
  dev.destroy();
  console.log(`flow3d: last rel ${prev} ${step} steps nuL=${nuL.toFixed(4)} uLmax~${(maxV / scale).toFixed(4)} conv=${conv.toExponential(1)} ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  return { flowRate, maxVelocity: maxV, velocity: { raw: velPath, dtype: "float32", dims: dims0 } };
}
