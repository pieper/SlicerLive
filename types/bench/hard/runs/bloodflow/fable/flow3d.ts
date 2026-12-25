// Three-dimensional steady flow in a periodic duct of arbitrary cross-section, on WebGPU.
//
// Method: D3Q19 lattice Boltzmann, two-relaxation-time collision (magic parameter 3/16, so the wall
// position does not depend on viscosity), Guo body force, time-stepped entirely in a WGSL compute
// shader from rest until the flow rate stops changing. Walls: interpolated bounce-back (Bouzidi) with
// the sub-voxel wall position taken from the 0.5 level of a lightly blurred mask, which removes most
// of the staircase error of a voxelised lumen. The populations are stored as deviations from the
// rest state so that single precision is not wasted on the constant part.
import { initDevice } from "../../../../../../render/device.ts";

export interface VolumeRef { raw: string; dtype: string; dims: [number, number, number]; ijkToRAS?: number[][] }
export interface Flow3dInput { mask: VolumeRef; voxel: number; axis?: string; bodyForce: number; viscosity: number; density?: number }

const WGSL = /* wgsl */ `
struct Params { dims: vec4<u32>, par: vec4<f32> };
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> mask: array<u32>;
@group(0) @binding(2) var<storage, read> phi: array<f32>;
@group(0) @binding(3) var<storage, read> src: array<f32>;
@group(0) @binding(4) var<storage, read_write> dst: array<f32>;
@group(0) @binding(5) var<storage, read_write> vel: array<f32>;

const CX = array<i32, 19>(0, 1,-1, 0, 0, 0, 0, 1,-1, 1,-1, 1,-1, 1,-1, 0, 0, 0, 0);
const CY = array<i32, 19>(0, 0, 0, 1,-1, 0, 0, 1,-1,-1, 1, 0, 0, 0, 0, 1,-1, 1,-1);
const CZ = array<i32, 19>(0, 0, 0, 0, 0, 1,-1, 0, 0, 0, 0, 1,-1,-1, 1, 1,-1,-1, 1);
const W = array<f32, 19>(0.3333333333, 0.0555555556, 0.0555555556, 0.0555555556, 0.0555555556, 0.0555555556, 0.0555555556,
  0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778, 0.0277777778);

// Cell index of x, or -1 when x is outside the volume. The flow axis is periodic.
fn cellAt(xin: vec3<i32>) -> i32 {
  var x = xin;
  let d = vec3<i32>(P.dims.xyz);
  let ax = i32(P.dims.w);
  x[ax] = (x[ax] + d[ax]) % d[ax];
  if (any(x < vec3<i32>(0)) || any(x >= d)) { return -1; }
  return x.x + d.x * (x.y + d.y * x.z);
}

@compute @workgroup_size(4, 4, 4)
fn step(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (any(gid >= P.dims.xyz)) { return; }
  let x = vec3<i32>(gid);
  let cell = cellAt(x);
  if (mask[cell] == 0u) { vel[cell] = 0.0; return; }
  var cx = CX; var cy = CY; var cz = CZ; var w = W;
  let omegaP = P.par.x; let omegaM = P.par.y; let interp = P.par.w > 0.5;
  let base = u32(cell) * 19u;
  var f: array<f32, 19>;
  f[0] = src[base];
  for (var j = 1u; j < 19u; j++) {
    let cj = vec3<i32>(cx[j], cy[j], cz[j]);
    let s = cellAt(x - cj);
    var fluid = false;
    if (s >= 0) { fluid = mask[s] != 0u; }
    if (fluid) { f[j] = src[u32(s) * 19u + j]; continue; }
    // the wall lies between x and x - cj: population i = opposite(j) left towards it
    let i = j + 1u - 2u * ((j + 1u) % 2u);
    let fi = src[base + i];
    var q = 0.5;
    if (interp) {
      let pf = phi[cell];
      var ps = 0.0;
      if (s >= 0) { ps = phi[s]; }
      q = clamp((pf - 0.5) / max(pf - ps, 1e-6), 0.02, 1.0);
    }
    if (q < 0.5) {
      let s2 = cellAt(x + cj);
      var fluid2 = false;
      if (s2 >= 0) { fluid2 = mask[s2] != 0u; }
      if (fluid2) { f[j] = 2.0 * q * fi + (1.0 - 2.0 * q) * src[u32(s2) * 19u + i]; }
      else { f[j] = fi; }
    } else {
      f[j] = fi / (2.0 * q) + (1.0 - 1.0 / (2.0 * q)) * src[base + j];
    }
  }
  var rho = 0.0;
  var mom = vec3<f32>(0.0);
  for (var j = 0u; j < 19u; j++) {
    rho += f[j];
    mom += f[j] * vec3<f32>(f32(cx[j]), f32(cy[j]), f32(cz[j]));
  }
  var F = vec3<f32>(0.0);
  F[P.dims.w] = P.par.z;
  let u = mom + 0.5 * F;
  dst[base] = f[0] - omegaP * (f[0] - w[0] * rho);
  for (var i = 1u; i < 19u; i += 2u) {
    let c = vec3<f32>(f32(cx[i]), f32(cy[i]), f32(cz[i]));
    let fp = 0.5 * (f[i] + f[i + 1u]);
    let fm = 0.5 * (f[i] - f[i + 1u]);
    let dp = omegaP * (fp - w[i] * rho);
    let dm = omegaM * (fm - 3.0 * w[i] * dot(c, u));
    let Fi = (1.0 - 0.5 * omegaM) * 3.0 * w[i] * dot(c, F);
    dst[base + i] = f[i] - dp - dm + Fi;
    dst[base + i + 1u] = f[i + 1u] - dp + dm - Fi;
  }
  vel[cell] = u[P.dims.w];
}
`;

/** Blur the mask across the duct (not along it) with a few binomial passes: its 0.5 level is the wall. */
function wallField(mask: Uint8Array, dims: number[], axis: number, passes: number): Float32Array {
  const [ni, nj, nk] = dims, n = ni * nj * nk;
  let a = new Float32Array(n), b = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = mask[i] ? 1 : 0;
  const strides = [1, ni, ni * nj];
  for (let pass = 0; pass < passes; pass++) for (let ax = 0; ax < 3; ax++) {
    if (ax === axis) continue;
    const st = strides[ax], len = dims[ax];
    for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
      const idx = i + ni * (j + nj * k), pos = [i, j, k][ax];
      const lo = pos > 0 ? a[idx - st] : 0, hi = pos < len - 1 ? a[idx + st] : 0;
      b[idx] = 0.25 * lo + 0.5 * a[idx] + 0.25 * hi;
    }
    [a, b] = [b, a];
  }
  return a;
}

export async function flow3d(inp: Flow3dInput, outPath: string) {
  const full = inp.mask.dims, nFull = full[0] * full[1] * full[2];
  const axis0 = Math.max(0, ["i", "j", "k"].indexOf((inp.axis ?? "k").toLowerCase()));
  const bytes0 = Deno.readFileSync(inp.mask.raw);
  const m0 = inp.mask.dtype === "float32" ? Uint8Array.from(new Float32Array(bytes0.buffer, bytes0.byteOffset, nFull), (v) => v > 0.5 ? 1 : 0) : Uint8Array.from(bytes0.subarray(0, nFull), (v) => v ? 1 : 0);
  // A duct that is the same in every cross-section is periodic with any period. When the whole volume would
  // take too long (or too much memory), solve a shorter periodic length of the same duct, still in 3D, and
  // repeat the result along the axis.
  const strides0 = [1, full[0], full[0] * full[1]];
  let invariant = true, lumen = 0;
  for (let k = 0; k < full[2] && invariant; k++) for (let j = 0; j < full[1]; j++) for (let i = 0; i < full[0]; i++) {
    const p = [i, j, k], idx = i + full[0] * (j + full[1] * k);
    if (p[axis0] === 0) lumen += m0[idx];
    else if (m0[idx] !== m0[idx - p[axis0] * strides0[axis0]]) { invariant = false; break; }
  }
  const estSteps = 12 * Math.max(50, lumen / (Math.PI * 5.78 / 3)), workBudget = Number(Deno.env.get("FLOW3D_WORK") ?? 6e10);
  let nSim = full[axis0];
  if (invariant && nSim > 4 && nFull * estSteps > workBudget) nSim = Math.max(4, Math.floor(full[axis0] * workBudget / (nFull * estSteps)));
  const dims = full.slice() as [number, number, number]; dims[axis0] = nSim;
  const [ni, nj, nk] = dims, n = ni * nj * nk;
  const sub = new Uint8Array(n);
  for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) sub[i + ni * (j + nj * k)] = m0[i + full[0] * (j + full[1] * k)];
  const result = await solve(sub, dims, axis0, inp, nSim);
  // back to the full volume
  let vel = result.vel;
  if (nSim !== full[axis0]) {
    vel = new Float32Array(nFull);
    for (let k = 0; k < full[2]; k++) for (let j = 0; j < full[1]; j++) for (let i = 0; i < full[0]; i++) {
      const p = [i, j, k]; p[axis0] %= nSim;
      vel[i + full[0] * (j + full[1] * k)] = result.vel[p[0] + ni * (p[1] + nj * p[2])];
    }
    console.log(`flow3d: solved a periodic length of ${nSim} of ${full[axis0]} voxels along the axis (the duct is the same in every cross-section)`);
  }
  const absOut = outPath.startsWith("/") ? outPath : `${Deno.cwd()}/${outPath}`;
  const rawPath = absOut.replace(/\.json$/i, "") + ".velocity.raw";
  Deno.writeFileSync(rawPath, new Uint8Array(vel.buffer, vel.byteOffset, vel.byteLength));
  return {
    flowRate: result.flowRate, maxVelocity: result.vmax,
    velocity: { raw: rawPath, dtype: "float32", dims: full, ijkToRAS: inp.mask.ijkToRAS },
    steps: result.steps, converged: result.converged, simulatedDims: dims, method: "D3Q19 TRT lattice Boltzmann, interpolated bounce-back walls, WGSL compute",
  };
}

async function solve(mask8: Uint8Array, dims: number[], axis: number, inp: Flow3dInput, _nSim: number) {
  const [ni, nj, nk] = dims, n = ni * nj * nk;
  const mode = Deno.env.get("FLOW3D_WALL") ?? "interp";
  const passes = Number(Deno.env.get("FLOW3D_BLUR") ?? 3);
  const phi = wallField(mask8, dims, axis, passes);
  // Blurring pulls the 0.5 level towards the inside of a convex wall by about (variance / 2) * curvature.
  // Estimate the curvature of the level set and move the level to compensate.
  if (mode === "interp") {
    curvatureCorrect(phi, mask8, dims, axis, passes * 0.5);
    // the lumen is what lies inside the smooth wall, so that inside and outside voxels are treated alike
    if (Deno.env.get("FLOW3D_FLUID") !== "mask") for (let i = 0; i < n; i++) mask8[i] = phi[i] > 0.5 ? 1 : 0;
  }

  const tauP = Number(Deno.env.get("FLOW3D_TAU") ?? 1.5), nu = (tauP - 0.5) / 3;
  const tauM = 0.5 + (3 / 16) / (tauP - 0.5);
  const force = 1e-4;

  const { device } = await initDevice();
  const mk = (size: number, usage: number) => device.createBuffer({ size: Math.ceil(size / 4) * 4, usage });
  const S = GPUBufferUsage.STORAGE, CD = GPUBufferUsage.COPY_DST, CS = GPUBufferUsage.COPY_SRC;
  const ubuf = mk(32, GPUBufferUsage.UNIFORM | CD);
  const u = new ArrayBuffer(32);
  new Uint32Array(u, 0, 4).set([ni, nj, nk, axis]);
  new Float32Array(u, 16, 4).set([1 / tauP, 1 / tauM, force, mode === "interp" ? 1 : 0]);
  device.queue.writeBuffer(ubuf, 0, u);
  const maskBuf = mk(n * 4, S | CD), phiBuf = mk(n * 4, S | CD);
  device.queue.writeBuffer(maskBuf, 0, Uint32Array.from(mask8));
  device.queue.writeBuffer(phiBuf, 0, phi);
  const fA = mk(n * 19 * 4, S), fB = mk(n * 19 * 4, S); // zero-initialised: fluid at rest
  const velBuf = mk(n * 4, S | CS), readBuf = mk(n * 4, GPUBufferUsage.MAP_READ | CD);
  const module = device.createShaderModule({ code: WGSL });
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "step" } });
  const bind = (a: GPUBuffer, b: GPUBuffer) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [ubuf, maskBuf, phiBuf, a, b, velBuf].map((buffer, binding) => ({ binding, resource: { buffer } })) });
  const groups = [bind(fA, fB), bind(fB, fA)];
  const wg = [Math.ceil(ni / 4), Math.ceil(nj / 4), Math.ceil(nk / 4)];

  let fluid = 0; for (let i = 0; i < n; i++) fluid += mask8[i];
  const nAxis = dims[axis], area = fluid / nAxis;
  // momentum diffuses across the duct in roughly area / (pi^2 nu) steps
  const tDiff = Math.max(50, area / (Math.PI * 5.78 * nu));
  const chunk = Math.max(20, 2 * Math.round(tDiff / 4 / 2));
  const tStart = performance.now(), budgetMs = Number(Deno.env.get("FLOW3D_BUDGET_S") ?? 420) * 1000;
  let steps = 0, vel = new Float32Array(n), prevSum = 0, prevDelta = Infinity, reason = "budget";
  const readVel = async () => {
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(velBuf, 0, readBuf, 0, n * 4);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    vel = new Float32Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
  };
  while (true) {
    for (let done = 0; done < chunk;) {
      const enc = device.createCommandEncoder();
      const batch = Math.min(chunk - done, 64);
      for (let s = 0; s < batch; s++) {
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline); pass.setBindGroup(0, groups[(steps + s) % 2]);
        pass.dispatchWorkgroups(wg[0], wg[1], wg[2]); pass.end();
      }
      device.queue.submit([enc.finish()]);
      done += batch; steps += batch;
      if (performance.now() - tStart > budgetMs) break;
    }
    await readVel();
    let sum = 0; for (let i = 0; i < n; i++) sum += vel[i];
    if (!Number.isFinite(sum)) throw new Error("flow3d diverged");
    const delta = Math.abs(sum - prevSum), ratio = delta / prevDelta;
    // geometric convergence: what is left is about delta * ratio / (1 - ratio)
    const left = ratio < 1 ? delta * ratio / (1 - ratio) : delta * 100;
    if (steps > 2 * chunk && left < 2e-5 * Math.abs(sum)) { reason = "converged"; break; }
    if (sum === 0 && steps > 4 * chunk) { reason = "no flow"; break; }
    prevSum = sum; prevDelta = delta;
    if (performance.now() - tStart > budgetMs) break;
  }
  // lattice -> physical: u = (G / mu) dx^2 * u_lb * nu_lb / g_lb   (steady Stokes flow is linear in G / mu)
  const scale = (inp.bodyForce / inp.viscosity) * inp.voxel * inp.voxel * nu / force;
  let sum = 0, vmax = 0;
  for (let i = 0; i < n; i++) { vel[i] *= scale; sum += vel[i]; if (Math.abs(vel[i]) > Math.abs(vmax)) vmax = vel[i]; }
  // flow through a cross-section, averaged over the cross-sections along the axis
  const flowRate = sum / nAxis * inp.voxel * inp.voxel;
  device.destroy();
  console.log(`flow3d: ${ni}x${nj}x${nk}, ${fluid} lumen voxels, ${steps} LBM steps (${reason}), wall=${mode}, Q=${flowRate.toPrecision(6)} mm^3/s, umax=${vmax.toPrecision(6)} mm/s`);
  return { vel, flowRate, vmax, steps, converged: reason === "converged" };
}

/** Shift phi so that its 0.5 level sits where the unblurred wall was: add (variance/2) * curvature * |grad phi|. */
function curvatureCorrect(phi: Float32Array, mask: Uint8Array, dims: number[], axis: number, variance: number) {
  if (Deno.env.get("FLOW3D_CURV") === "0") return;
  const [ni, nj, nk] = dims, strides = [1, ni, ni * nj];
  const [a1, a2] = [0, 1, 2].filter((a) => a !== axis);
  const s1 = strides[a1], s2 = strides[a2], n1 = dims[a1], n2 = dims[a2];
  const out = new Float32Array(phi.length);
  out.set(phi);
  // A blur of variance v is, to first order, phi + (v/2) lap(phi). Across the wall phi is a smoothed step whose
  // own second derivative along the normal is antisymmetric about the 0.5 level and so vanishes there; what is
  // left of the Laplacian at the level is curvature * |grad phi|. Undo it: phi - (v/2) * kappa * |grad|.
  for (let k = 0; k < nk; k++) for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    const p = [i, j, k], idx = i + ni * (j + nj * k);
    if (p[a1] < 1 || p[a1] > n1 - 2 || p[a2] < 1 || p[a2] > n2 - 2) continue;
    const c = phi[idx];
    if (c < 0.02 || c > 0.98) continue;
    const gx = 0.5 * (phi[idx + s1] - phi[idx - s1]), gy = 0.5 * (phi[idx + s2] - phi[idx - s2]);
    const gxx = phi[idx + s1] - 2 * c + phi[idx - s1], gyy = phi[idx + s2] - 2 * c + phi[idx - s2];
    const gxy = 0.25 * (phi[idx + s1 + s2] - phi[idx + s1 - s2] - phi[idx - s1 + s2] + phi[idx - s1 - s2]);
    const g2 = gx * gx + gy * gy;
    if (g2 < 1e-8) continue;
    // curvature of the level set times |grad|: (gxx gy^2 - 2 gx gy gxy + gyy gx^2) / |grad|^2
    const kg = (gxx * gy * gy - 2 * gx * gy * gxy + gyy * gx * gx) / g2;
    out[idx] = c - 0.5 * variance * kg;
  }
  phi.set(out);
  void mask;
}
