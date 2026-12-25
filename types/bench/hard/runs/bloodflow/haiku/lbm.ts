// Steady 3D Navier-Stokes in a periodic straight duct, solved by lattice Boltzmann (D3Q19, BGK,
// Guo body force, halfway bounce-back on the lumen wall) with the time stepping in WGSL.
//
// Why the lattice units can be chosen freely: for a fully developed duct flow the convective
// term vanishes, so the steady solution is Stokes flow u = (f/mu) phi(x), where phi depends only on
// the cross-section. The lattice run uses a viscosity and a force chosen for stability and a small
// Mach number, and the result is rescaled by (f/mu) dx^2 nu_lat / a_lat (see flow3dSolve).
import { initDevice } from "../../../../../../render/device.ts";

const WGSL = /* wgsl */ `
struct P { nx: u32, ny: u32, nz: u32, pad: u32, omega: f32, ax: f32, pad2: f32, pad3: f32 };
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<f32>;
@group(0) @binding(2) var<storage, read> mask: array<u32>;
@group(0) @binding(3) var<uniform> p: P;

const EX = array<i32, 19>(0,1,-1,0,0,0,0,1,-1,1,-1,1,-1,1,-1,0,0,0,0);
const EY = array<i32, 19>(0,0,0,1,-1,0,0,1,-1,-1,1,0,0,0,0,1,-1,1,-1);
const EZ = array<i32, 19>(0,0,0,0,0,1,-1,0,0,0,0,1,-1,-1,1,1,-1,-1,1);
const OPP = array<u32, 19>(0u,2u,1u,4u,3u,6u,5u,8u,7u,10u,9u,12u,11u,14u,13u,16u,15u,18u,17u);
const W = array<f32, 19>(1.0/3.0, 1.0/18.0,1.0/18.0,1.0/18.0,1.0/18.0,1.0/18.0,1.0/18.0,
  1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0,1.0/36.0);

@compute @workgroup_size(4, 4, 4)
fn step(@builtin(global_invocation_id) g: vec3<u32>) {
  if (g.x >= p.nx || g.y >= p.ny || g.z >= p.nz) { return; }
  let c = g.x + p.nx * (g.y + p.ny * g.z);
  if (mask[c] == 0u) {
    for (var i = 0u; i < 19u; i++) { dst[c * 19u + i] = 0.0; }
    return;
  }
  var f: array<f32, 19>;
  for (var i = 0u; i < 19u; i++) {
    let sx = i32(g.x) - EX[i];
    let sy = i32(g.y) - EY[i];
    let sz = (i32(g.z) - EZ[i] + i32(p.nz)) % i32(p.nz);
    var solid = sx < 0 || sy < 0 || sx >= i32(p.nx) || sy >= i32(p.ny);
    var sc = 0u;
    if (!solid) {
      sc = u32(sx) + p.nx * (u32(sy) + p.ny * u32(sz));
      solid = mask[sc] == 0u;
    }
    if (solid) { f[i] = src[c * 19u + OPP[i]]; } else { f[i] = src[sc * 19u + i]; }
  }
  var rho = 0.0; var mx = 0.0; var my = 0.0; var mz = 0.0;
  for (var i = 0u; i < 19u; i++) {
    rho += f[i];
    mx += f[i] * f32(EX[i]); my += f[i] * f32(EY[i]); mz += f[i] * f32(EZ[i]);
  }
  let F = vec3<f32>(0.0, 0.0, p.ax);
  let u = (vec3<f32>(mx, my, mz) + 0.5 * F) / rho;
  let uu = dot(u, u);
  for (var i = 0u; i < 19u; i++) {
    let e = vec3<f32>(f32(EX[i]), f32(EY[i]), f32(EZ[i]));
    let eu = dot(e, u);
    let feq = W[i] * rho * (1.0 + 3.0 * eu + 4.5 * eu * eu - 1.5 * uu);
    let eF = dot(e, F);
    let force = (1.0 - 0.5 * p.omega) * W[i] * (3.0 * (dot(e, F) - dot(u, F)) + 9.0 * eu * eF);
    dst[c * 19u + i] = f[i] - p.omega * (f[i] - feq) + force;
  }
}
`;

export interface LbmResult { flowRateLat: number; ux: Float32Array; steps: number; converged: boolean; }

/**
 * Run the lattice solver on a cropped mask (nx*ny*nz, x fastest, z periodic).
 * ax is the lattice body acceleration along +z. Returns the lattice velocity field (z component).
 */
export async function runLbm(mask: Uint8Array, nx: number, ny: number, nz: number, omega: number, ax: number, maxSteps: number): Promise<LbmResult> {
  const gpu = await initDevice();
  const dev = gpu.device;
  const N = nx * ny * nz;
  const fBytes = N * 19 * 4;
  const init = new Float32Array(N * 19);
  const W = [1 / 3, ...Array(6).fill(1 / 18), ...Array(12).fill(1 / 36)];
  for (let c = 0; c < N; c++) if (mask[c]) for (let i = 0; i < 19; i++) init[c * 19 + i] = W[i];
  const bufA = dev.createBuffer({ size: fBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const bufB = dev.createBuffer({ size: fBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  dev.queue.writeBuffer(bufA, 0, init);
  dev.queue.writeBuffer(bufB, 0, init);
  const maskBuf = dev.createBuffer({ size: N * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const m32 = new Uint32Array(N); for (let c = 0; c < N; c++) m32[c] = mask[c] ? 1 : 0;
  dev.queue.writeBuffer(maskBuf, 0, m32);
  const uni = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const pb = new ArrayBuffer(32);
  new Uint32Array(pb, 0, 4).set([nx, ny, nz, 0]);
  new Float32Array(pb, 16, 4).set([omega, ax, 0, 0]);
  dev.queue.writeBuffer(uni, 0, pb);
  const module = dev.createShaderModule({ code: WGSL });
  const pipeline = dev.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "step" } });
  const mk = (src: GPUBuffer, dst: GPUBuffer) => dev.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: src } }, { binding: 1, resource: { buffer: dst } },
      { binding: 2, resource: { buffer: maskBuf } }, { binding: 3, resource: { buffer: uni } },
    ],
  });
  const bgAB = mk(bufA, bufB), bgBA = mk(bufB, bufA);
  const staging = dev.createBuffer({ size: fBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const groups = [Math.ceil(nx / 4), Math.ceil(ny / 4), Math.ceil(nz / 4)];

  let cur = bufA; // holds the latest post-collision populations
  let steps = 0;
  const batch = 500;
  const readFlow = async (buf: GPUBuffer): Promise<{ q: number; f: Float32Array }> => {
    const enc = dev.createCommandEncoder();
    enc.copyBufferToBuffer(buf, 0, staging, 0, fBytes);
    dev.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const f = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    let q = 0;
    for (let c = 0; c < nx * ny; c++) { // slice z = 0
      if (!mask[c]) continue;
      let rho = 0, mz = 0;
      for (let i = 0; i < 19; i++) { const v = f[c * 19 + i]; rho += v; mz += v * (EZ[i]); }
      q += (mz + 0.5 * ax) / rho;
    }
    return { q, f };
  };
  const EZ = [0, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, -1, -1, 1, 1, -1, -1, 1];
  let qPrev = NaN, converged = false, last: Float32Array = init;
  const minSteps = 3000;
  while (steps < maxSteps) {
    const enc = dev.createCommandEncoder();
    for (let s = 0; s < batch; s++) {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, cur === bufA ? bgAB : bgBA);
      pass.dispatchWorkgroups(groups[0], groups[1], groups[2]);
      pass.end();
      cur = cur === bufA ? bufB : bufA;
    }
    dev.queue.submit([enc.finish()]);
    steps += batch;
    const { q, f } = await readFlow(cur);
    last = f;
    const rel = Math.abs(q - qPrev) / Math.max(Math.abs(q), 1e-30);
    if (steps >= minSteps && rel < 1e-8) { converged = true; break; }
    qPrev = q;
  }
  // velocity from the final populations
  const ux = new Float32Array(N);
  for (let c = 0; c < N; c++) {
    if (!mask[c]) continue;
    let rho = 0, mz = 0;
    for (let i = 0; i < 19; i++) { const v = last[c * 19 + i]; rho += v; mz += v * EZ[i]; }
    ux[c] = (mz + 0.5 * ax) / rho;
  }
  let qSum = 0; for (let c = 0; c < nx * ny; c++) qSum += ux[c];
  bufA.destroy(); bufB.destroy(); maskBuf.destroy(); uni.destroy(); staging.destroy(); dev.destroy();
  return { flowRateLat: qSum, ux, steps, converged };
}
