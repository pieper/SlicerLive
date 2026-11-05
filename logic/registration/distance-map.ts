// Rigid registration of one structure to its counterpart, by matching SIGNED DISTANCE MAPS.
//
// This follows Slicer's SegmentRegistration extension, which delegates to DistanceMapBasedRegistration:
//
//   1. take the joint bounding box of the two labels and pad it
//   2. crop both to it
//   3. compute a SIGNED distance map of each (ITK's SignedMaurerDistanceMapImageFilter)
//   4. register the two DISTANCE MAPS with BRAINSFit, rigid, cost metric MSE
//
// The point of step 3 is that it turns a registration with no correspondences into an ordinary
// intensity registration. A binary mask has gradient only on its surface, so a mean-squared-error
// optimiser sees nothing until the two already overlap. A distance map varies smoothly everywhere
// and its gradient points at the surface from any distance, which is what gives the method its
// capture range -- and why it beats matching centroids, which throw away the shape entirely.
//
// Matching ITK's convention: NEGATIVE inside, positive outside.
//
// Deliberately not copied: the label anti-aliasing before the distance map, and the B-spline
// stage. The first matters much less once the distance map is exact rather than approximated, and
// the second is deformable -- which is exactly what must not happen to data that SUV is read from.

import type { Vec3 } from "../../render/mat4.ts";
import { type RigidFit } from "./procrustes.ts";

/** Exact 1D squared-distance transform of a sampled function (Felzenszwalb & Huttenlocher). */
function edt1d(f: Float64Array, n: number, step: number, out: Float64Array): void {
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  const s2 = step * step;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + s2 * q * q) - (f[v[k]] + s2 * v[k] * v[k])) / (2 * s2 * q - 2 * s2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + s2 * q * q) - (f[v[k]] + s2 * v[k] * v[k])) / (2 * s2 * q - 2 * s2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const d = step * (q - v[k]);
    out[q] = d * d + f[v[k]];
  }
}

/** Exact Euclidean distance (mm) from every voxel to the nearest voxel where `inside` is true. */
function edt3(inside: (i: number) => boolean, dims: [number, number, number], spacing: Vec3): Float32Array {
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const d = new Float64Array(n);
  const BIG = 1e20;
  for (let i = 0; i < n; i++) d[i] = inside(i) ? 0 : BIG;
  const buf = new Float64Array(Math.max(nx, ny, nz));
  const out = new Float64Array(Math.max(nx, ny, nz));
  // x
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const base = (k * ny + j) * nx;
      for (let i = 0; i < nx; i++) buf[i] = d[base + i];
      edt1d(buf, nx, spacing[0], out);
      for (let i = 0; i < nx; i++) d[base + i] = out[i];
    }
  }
  // y
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) buf[j] = d[(k * ny + j) * nx + i];
      edt1d(buf, ny, spacing[1], out);
      for (let j = 0; j < ny; j++) d[(k * ny + j) * nx + i] = out[j];
    }
  }
  // z
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      for (let k = 0; k < nz; k++) buf[k] = d[(k * ny + j) * nx + i];
      edt1d(buf, nz, spacing[2], out);
      for (let k = 0; k < nz; k++) d[(k * ny + j) * nx + i] = out[k];
    }
  }
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) r[i] = Math.sqrt(d[i]);
  return r;
}

/** Signed distance in mm: NEGATIVE inside the mask, positive outside, as ITK orients it.
 *
 *  One convention differs from ITK's SignedMaurerDistanceMapImageFilter, deliberately: distance
 *  here is measured to the nearest voxel CENTRE of the other phase, where ITK measures to the
 *  object BOUNDARY. The two differ by about half a voxel. It does not matter for registration --
 *  both maps are built the same way, so the offset is common to fixed and moving and cancels in
 *  the difference -- but it does mean these numbers are not directly comparable with ITK's. */
export function signedDistanceMap(
  mask: ArrayLike<number>,
  dims: [number, number, number],
  spacing: Vec3,
): Float32Array {
  const outside = edt3((i) => mask[i] !== 0, dims, spacing);
  const inside = edt3((i) => mask[i] === 0, dims, spacing);
  const n = dims[0] * dims[1] * dims[2];
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = mask[i] ? -inside[i] : outside[i];
  return out;
}

export interface Box {
  lo: [number, number, number];
  hi: [number, number, number];
}

/** Padded bounding box of the UNION of two masks, clamped to the volume. Padding matters: without
 *  it the optimiser has no room to move the moving structure before it leaves the box. */
export function unionBox(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  dims: [number, number, number],
  pad: [number, number, number] = [10, 10, 10],
): Box | null {
  const [nx, ny, nz] = dims;
  const lo = [nx, ny, nz];
  const hi = [-1, -1, -1];
  for (let k = 0, idx = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++, idx++) {
        if (!a[idx] && !b[idx]) continue;
        if (i < lo[0]) lo[0] = i;
        if (j < lo[1]) lo[1] = j;
        if (k < lo[2]) lo[2] = k;
        if (i > hi[0]) hi[0] = i;
        if (j > hi[1]) hi[1] = j;
        if (k > hi[2]) hi[2] = k;
      }
    }
  }
  if (hi[0] < 0) return null;
  return {
    lo: [Math.max(0, lo[0] - pad[0]), Math.max(0, lo[1] - pad[1]), Math.max(0, lo[2] - pad[2])],
    hi: [Math.min(nx - 1, hi[0] + pad[0]), Math.min(ny - 1, hi[1] + pad[1]), Math.min(nz - 1, hi[2] + pad[2])],
  };
}

export function cropMask(
  mask: ArrayLike<number>,
  dims: [number, number, number],
  box: Box,
): { data: Uint8Array; dims: [number, number, number] } {
  const [nx, ny] = dims;
  const w = box.hi[0] - box.lo[0] + 1, h = box.hi[1] - box.lo[1] + 1, d = box.hi[2] - box.lo[2] + 1;
  const out = new Uint8Array(w * h * d);
  for (let k = 0; k < d; k++) {
    for (let j = 0; j < h; j++) {
      const src = ((k + box.lo[2]) * ny + (j + box.lo[1])) * nx + box.lo[0];
      const dst = (k * h + j) * w;
      for (let i = 0; i < w; i++) out[dst + i] = mask[src + i] ? 1 : 0;
    }
  }
  return { data: out, dims: [w, h, d] };
}

/** Rotation matrix (row-major 3x3) from a small-angle rotation vector, exactly (Rodrigues). */
function rodrigues(r: Vec3): number[] {
  const t = Math.hypot(r[0], r[1], r[2]);
  if (t < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [x, y, z] = [r[0] / t, r[1] / t, r[2] / t];
  const c = Math.cos(t), s = Math.sin(t), C = 1 - c;
  return [
    x * x * C + c, x * y * C - z * s, x * z * C + y * s,
    y * x * C + z * s, y * y * C + c, y * z * C - x * s,
    z * x * C - y * s, z * y * C + x * s, z * z * C + c,
  ];
}

export interface DistanceMapFitOptions {
  /** Voxel padding around the joint bounding box. */
  pad?: [number, number, number];
  /** Clamp the distance maps to this many mm, so far-away voxels cannot dominate the mean square. */
  clampMm?: number;
  /** Starting rigid transform, moving -> fixed, row-major 4x4. Defaults to centroid alignment. */
  initial?: number[];
  maxIterations?: number;
}

export interface DistanceMapFit extends RigidFit {
  /** Final mean squared difference of the two distance maps, mm^2. */
  mse: number;
  /** Mean squared difference before optimising, for comparison. */
  mseInitial: number;
  /** Voxels compared. */
  samples: number;
  /** Size of the cropped region actually registered. */
  box: Box;
}

/**
 * Register `moving` onto `fixed` rigidly by matching their signed distance maps.
 *
 * Both masks must be on the SAME grid. The returned matrix maps a point in the grid's world
 * coordinates (index * spacing + origin) from moving space to fixed space.
 */
export function registerByDistanceMap(
  fixed: ArrayLike<number>,
  moving: ArrayLike<number>,
  dims: [number, number, number],
  spacing: Vec3,
  origin: Vec3 = [0, 0, 0],
  opts: DistanceMapFitOptions = {},
): DistanceMapFit | null {
  const box = unionBox(fixed, moving, dims, opts.pad ?? [10, 10, 10]);
  if (!box) return null;
  const f = cropMask(fixed, dims, box);
  const m = cropMask(moving, dims, box);
  const [w, h, d] = f.dims;
  if (w < 4 || h < 4 || d < 4) return null;

  const clamp = opts.clampMm ?? 30;
  const dfRaw = signedDistanceMap(f.data, f.dims, spacing);
  const dmRaw = signedDistanceMap(m.data, m.dims, spacing);
  const df = new Float32Array(dfRaw.length), dm = new Float32Array(dmRaw.length);
  for (let i = 0; i < dfRaw.length; i++) {
    df[i] = Math.max(-clamp, Math.min(clamp, dfRaw[i]));
    dm[i] = Math.max(-clamp, Math.min(clamp, dmRaw[i]));
  }

  // World position of the cropped region's voxel (0,0,0), and the centre we rotate about.
  const o: Vec3 = [
    origin[0] + box.lo[0] * spacing[0],
    origin[1] + box.lo[1] * spacing[1],
    origin[2] + box.lo[2] * spacing[2],
  ];
  const centroid = (mask: Uint8Array): Vec3 => {
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (let k = 0, idx = 0; k < d; k++) {
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++, idx++) {
          if (!mask[idx]) continue;
          sx += i; sy += j; sz += k; n++;
        }
      }
    }
    return n ? [o[0] + (sx / n) * spacing[0], o[1] + (sy / n) * spacing[1], o[2] + (sz / n) * spacing[2]] : o;
  };
  const cf = centroid(f.data), cm = centroid(m.data);
  const pivot = cm;

  /** Sample the moving distance map at a world point, trilinearly; outside the box it is clamped. */
  const sample = (x: number, y: number, z: number): number => {
    let fx = (x - o[0]) / spacing[0], fy = (y - o[1]) / spacing[1], fz = (z - o[2]) / spacing[2];
    fx = Math.max(0, Math.min(w - 1, fx));
    fy = Math.max(0, Math.min(h - 1, fy));
    fz = Math.max(0, Math.min(d - 1, fz));
    const i0 = Math.floor(fx), j0 = Math.floor(fy), k0 = Math.floor(fz);
    const i1 = Math.min(w - 1, i0 + 1), j1 = Math.min(h - 1, j0 + 1), k1 = Math.min(d - 1, k0 + 1);
    const tx = fx - i0, ty = fy - j0, tz = fz - k0;
    const at = (i: number, j: number, k: number) => dm[(k * h + j) * w + i];
    const a = at(i0, j0, k0) + (at(i1, j0, k0) - at(i0, j0, k0)) * tx;
    const b = at(i0, j1, k0) + (at(i1, j1, k0) - at(i0, j1, k0)) * tx;
    const c = at(i0, j0, k1) + (at(i1, j0, k1) - at(i0, j0, k1)) * tx;
    const e = at(i0, j1, k1) + (at(i1, j1, k1) - at(i0, j1, k1)) * tx;
    return (a + (b - a) * ty) + ((c + (e - c) * ty) - (a + (b - a) * ty)) * tz;
  };

  // Parameters: rotation vector (rad) about the moving centroid, then translation (mm).
  // Sampling every voxel of a bone-sized box is cheap; a stride keeps big boxes affordable.
  const target = 20000;
  const stride = Math.max(1, Math.round(Math.cbrt((w * h * d) / target)));
  const cost = (p: number[]): number => {
    const R = rodrigues([p[0], p[1], p[2]]);
    let sum = 0, n = 0;
    for (let k = 0; k < d; k += stride) {
      for (let j = 0; j < h; j += stride) {
        for (let i = 0; i < w; i += stride) {
          const fv = df[(k * h + j) * w + i];
          // Only compare near the surfaces; far-field voxels are constant after clamping and
          // would otherwise swamp the mean with a term that says nothing about alignment.
          if (fv >= clamp || fv <= -clamp) continue;
          const x = o[0] + i * spacing[0], y = o[1] + j * spacing[1], z = o[2] + k * spacing[2];
          // Inverse-map the fixed point into moving space.
          const dx = x - p[3] - pivot[0], dy = y - p[4] - pivot[1], dz = z - p[5] - pivot[2];
          const mx = pivot[0] + R[0] * dx + R[3] * dy + R[6] * dz;
          const my = pivot[1] + R[1] * dx + R[4] * dy + R[7] * dz;
          const mz = pivot[2] + R[2] * dx + R[5] * dy + R[8] * dz;
          const diff = fv - sample(mx, my, mz);
          sum += diff * diff;
          n++;
        }
      }
    }
    return n ? sum / n : Infinity;
  };

  // Start from centroid alignment -- translation only, which is exactly what a centroid determines.
  let p = [0, 0, 0, cf[0] - cm[0], cf[1] - cm[1], cf[2] - cm[2]];
  if (opts.initial && opts.initial.length === 16) {
    const M = opts.initial;
    p = [0, 0, 0, M[3], M[7], M[11]];
  }
  const mseInitial = cost([0, 0, 0, 0, 0, 0]);
  let best = cost(p);

  // Coordinate descent with shrinking steps. Deterministic, derivative-free, and more than enough
  // for six parameters on a smooth cost -- which is the whole reason for using distance maps.
  let rotStep = 0.12, tStep = Math.max(...spacing) * 3;
  const maxIter = opts.maxIterations ?? 60;
  for (let iter = 0; iter < maxIter && (rotStep > 1e-4 || tStep > 0.05); iter++) {
    let improved = false;
    for (let axis = 0; axis < 6; axis++) {
      const step = axis < 3 ? rotStep : tStep;
      for (const dir of [1, -1]) {
        const q = p.slice();
        q[axis] += dir * step;
        const c = cost(q);
        if (c < best) { best = c; p = q; improved = true; break; }
      }
    }
    if (!improved) { rotStep *= 0.5; tStep *= 0.5; }
  }

  const R = rodrigues([p[0], p[1], p[2]]);
  // Compose: rotate about the moving centroid, then translate.
  const t: Vec3 = [
    pivot[0] + p[3] - (R[0] * pivot[0] + R[1] * pivot[1] + R[2] * pivot[2]),
    pivot[1] + p[4] - (R[3] * pivot[0] + R[4] * pivot[1] + R[5] * pivot[2]),
    pivot[2] + p[5] - (R[6] * pivot[0] + R[7] * pivot[1] + R[8] * pivot[2]),
  ];
  const matrix = [
    R[0], R[1], R[2], t[0],
    R[3], R[4], R[5], t[1],
    R[6], R[7], R[8], t[2],
    0, 0, 0, 1,
  ];
  const angle = Math.hypot(p[0], p[1], p[2]) * 180 / Math.PI;
  return {
    matrix,
    rotationDeg: angle,
    translationMm: [p[3], p[4], p[5]],
    // RMS of the distance-map difference: how far the surfaces are apart, in mm.
    rmsMm: Math.sqrt(best),
    residuals: [],
    n: 1,
    mse: best,
    mseInitial,
    samples: Math.round((w * h * d) / (stride ** 3)),
    box,
  };
}


/** A mask with the grid it lives on. Axis-aligned, so only origin, spacing and dims are needed. */
export interface GriddedMask {
  mask: ArrayLike<number>;
  dims: [number, number, number];
  /** World position of voxel (0,0,0). */
  origin: Vec3;
  spacing: Vec3;
}

/**
 * Put two masks on ONE grid that covers both, in world coordinates.
 *
 * Resampling the moving mask onto the FIXED study's grid silently clips whatever falls outside it,
 * and two whole-body scans rarely cover the same range: on the ACRIN pair the baseline pelvis sits
 * below the follow-up's first slice, so the hip bones arrived at the registration with a slice
 * missing and could not be fitted. Slicer avoids this the same way, by resampling both onto a
 * common reference geometry.
 *
 * Both grids must share spacing and orientation (axis-aligned); only the origins may differ.
 */
export function onCommonGrid(
  a: GriddedMask,
  b: GriddedMask,
): { a: Uint8Array; b: Uint8Array; dims: [number, number, number]; origin: Vec3; spacing: Vec3 } | null {
  for (let i = 0; i < 3; i++) {
    if (Math.abs(a.spacing[i] - b.spacing[i]) > 1e-6) return null;
  }
  const sp = a.spacing;
  // World extent of each grid, then the union, snapped to a's phase so no interpolation is needed.
  const lo: Vec3 = [0, 0, 0], hi: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const al = a.origin[i], ah = a.origin[i] + (a.dims[i] - 1) * sp[i];
    const bl = b.origin[i], bh = b.origin[i] + (b.dims[i] - 1) * sp[i];
    lo[i] = Math.min(al, bl);
    hi[i] = Math.max(ah, bh);
  }
  const dims: [number, number, number] = [0, 0, 0];
  const origin: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    // Keep a's sample phase: shift the union's lower bound to the nearest of a's sample positions.
    const steps = Math.ceil((a.origin[i] - lo[i]) / sp[i] - 1e-6);
    origin[i] = a.origin[i] - steps * sp[i];
    dims[i] = Math.max(1, Math.round((hi[i] - origin[i]) / sp[i]) + 1);
  }
  const n = dims[0] * dims[1] * dims[2];
  if (!Number.isFinite(n) || n <= 0 || n > 400_000_000) return null;

  const place = (m: GriddedMask): Uint8Array => {
    const out = new Uint8Array(n);
    const off = [0, 1, 2].map((i) => Math.round((m.origin[i] - origin[i]) / sp[i]));
    const [mx, my, mz] = m.dims;
    for (let k = 0; k < mz; k++) {
      const dk = k + off[2];
      if (dk < 0 || dk >= dims[2]) continue;
      for (let j = 0; j < my; j++) {
        const dj = j + off[1];
        if (dj < 0 || dj >= dims[1]) continue;
        const src = (k * my + j) * mx;
        const dst = (dk * dims[1] + dj) * dims[0] + off[0];
        for (let i = 0; i < mx; i++) {
          const di = off[0] + i;
          if (di < 0 || di >= dims[0]) continue;
          if (m.mask[src + i]) out[dst + i] = 1;
        }
      }
    }
    return out;
  };
  return { a: place(a), b: place(b), dims, origin, spacing: sp };
}

/** Register two masks that live on DIFFERENT grids, by putting them on a common one first. */
export function registerGriddedMasks(
  fixed: GriddedMask,
  moving: GriddedMask,
  opts: DistanceMapFitOptions = {},
): DistanceMapFit | null {
  const c = onCommonGrid(fixed, moving);
  if (!c) return null;
  return registerByDistanceMap(c.a, c.b, c.dims, c.spacing, c.origin, opts);
}
