// flow3d verb: steady duct flow on a voxel mask via lbm.ts, rescaled to physical units.
import { runLbm } from "./lbm.ts";
import { writeFloat32, readVolume } from "./volume.ts";

export async function flow3dSolve(input: any, velocityPath: string) {
  const vol = readVolume(input.mask);
  const D = vol.dims, mask = vol.data as Uint8Array;
  const dx: number = input.voxel;
  const ai = { i: 0, j: 1, k: 2 }[input.axis as "i" | "j" | "k"] ?? 2;
  const others = [0, 1, 2].filter((a) => a !== ai);
  const LD = [D[others[0]], D[others[1]], D[ai]];
  const idx = (x: number, y: number, z: number) => {
    const p = [0, 0, 0]; p[others[0]] = x; p[others[1]] = y; p[ai] = z;
    return p[0] + D[0] * (p[1] + D[1] * p[2]);
  };
  // bounding box over the lattice x,y plane, padded by two solid voxels
  let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
  for (let x = 0; x < LD[0]; x++) for (let y = 0; y < LD[1]; y++) for (let z = 0; z < LD[2]; z++) {
    if (mask[idx(x, y, z)]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  if (x1 < 0) throw new Error("empty mask");
  const pad = 2;
  const nx = x1 - x0 + 1 + 2 * pad, ny = y1 - y0 + 1 + 2 * pad, nz = LD[2];
  const cm = new Uint8Array(nx * ny * nz);
  let area = 0;
  for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) for (let z = 0; z < nz; z++) {
    const sx = x - pad + x0, sy = y - pad + y0;
    if (sx < 0 || sy < 0 || sx > x1 || sy > y1) continue;
    const v = mask[idx(sx, sy, z)] ? 1 : 0;
    cm[x + nx * (y + ny * z)] = v;
    if (z === 0) area += v;
  }
  const Req = Math.sqrt(area / Math.PI); // lattice units (voxels)
  const nuLat = 1 / 6; // tau = 1
  const omega = 1 / (3 * nuLat + 0.5);
  const phiMax = Math.max(Req * Req / 4, 1);
  const aLat = (0.02 * nuLat) / phiMax; // keeps lattice velocities small (Mach)
  const maxSteps = Math.ceil(40000 + 40 * (Req * Req) / nuLat);
  const r = await runLbm(cm, nx, ny, nz, omega, aLat, maxSteps);
  // physical scale: u = (G/mu) dx^2 (nuLat/aLat) u_lat
  const G = input.bodyForce as number, mu = input.viscosity as number;
  const C = (G / mu) * dx * dx * (nuLat / aLat);
  let vmax = 0;
  const out = new Float32Array(D[0] * D[1] * D[2]);
  for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) for (let z = 0; z < nz; z++) {
    const c = x + nx * (y + ny * z);
    if (!cm[c]) continue;
    const u = r.ux[c] * C;
    if (u > vmax) vmax = u;
    const sx = x - pad + x0, sy = y - pad + y0;
    const p = [0, 0, 0]; p[others[0]] = sx; p[others[1]] = sy; p[ai] = z;
    out[p[0] + D[0] * (p[1] + D[1] * p[2])] = u;
  }
  writeFloat32(velocityPath, out);
  const flowRate = dx * dx * C * r.flowRateLat; // z = 0 slice
  console.log(`flow3d: Req=${Req.toFixed(3)} steps=${r.steps} converged=${r.converged} flowRate=${flowRate}`);
  return { flowRate, maxVelocity: vmax, velocity: { raw: velocityPath } };
}
