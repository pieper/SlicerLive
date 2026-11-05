// Statistics over a region of a scalar volume.
//
// This is the thing every reading workstation has and nobody writes down: drag a shape, get the
// numbers. It is deliberately free of any modality knowledge -- it does not know what a Hounsfield
// unit or an SUV is -- so the same code serves a CT density readout, a PET uptake readout, and a
// dose or ADC map. The caller supplies a scale and a unit label.
//
// Everything here is CPU and exact. A box on a 512x512 CT is a few hundred thousand voxels, which
// is well under a frame; the GPU path belongs to the whole-volume kernels, not to this.

import type { Vec3 } from "../../render/mat4.ts";

export interface RegionStats {
  /** Voxels inside the region. */
  count: number;
  /** Millilitres. */
  volumeMl: number;
  mean: number;
  /** Sample standard deviation (divisor n-1), which is what a reader expects from "SD".
   *  PET-IndiC uses divisor n; the difference is reported rather than hidden. */
  sd: number;
  /** Population standard deviation (divisor n), for comparison with PET-IndiC. */
  sdPopulation: number;
  min: number;
  max: number;
  median: number;
  /** Selected percentiles, by linear interpolation between order statistics. */
  p5: number;
  p25: number;
  p75: number;
  p95: number;
  sum: number;
}

export const EMPTY_STATS: RegionStats = {
  count: 0,
  volumeMl: 0,
  mean: NaN,
  sd: NaN,
  sdPopulation: NaN,
  min: NaN,
  max: NaN,
  median: NaN,
  p5: NaN,
  p25: NaN,
  p75: NaN,
  p95: NaN,
  sum: 0,
};

/** Linear-interpolated percentile of an ALREADY SORTED array. */
export function percentileSorted(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Statistics over the voxels a predicate accepts.
 *
 * `scale` converts the stored value to the display unit (SUV per raw count, or 1 for CT, where
 * the rescale has already been applied). It is applied ONCE here rather than to a copy of the
 * data, so no second buffer is allocated.
 */
export function statsOver(
  data: ArrayLike<number>,
  indices: Iterable<number>,
  voxelVolumeMm3: number,
  scale = 1,
): RegionStats {
  const vals: number[] = [];
  let sum = 0, min = Infinity, max = -Infinity;
  for (const idx of indices) {
    const v = data[idx] * scale;
    vals.push(v);
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const n = vals.length;
  if (n === 0) return { ...EMPTY_STATS };
  const mean = sum / n;
  let ss = 0;
  for (const v of vals) ss += (v - mean) * (v - mean);
  vals.sort((a, b) => a - b);
  return {
    count: n,
    volumeMl: (n * voxelVolumeMm3) / 1000,
    mean,
    sd: n > 1 ? Math.sqrt(ss / (n - 1)) : 0,
    sdPopulation: Math.sqrt(ss / n),
    min,
    max,
    median: percentileSorted(vals, 0.5),
    p5: percentileSorted(vals, 0.05),
    p25: percentileSorted(vals, 0.25),
    p75: percentileSorted(vals, 0.75),
    p95: percentileSorted(vals, 0.95),
    sum,
  };
}

/** Inclusive index box, clamped to the volume. Null when it falls entirely outside. */
export function clampBox(
  dims: readonly [number, number, number],
  a: Vec3,
  b: Vec3,
): { lo: [number, number, number]; hi: [number, number, number] } | null {
  const lo: [number, number, number] = [0, 0, 0];
  const hi: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const l = Math.round(Math.min(a[i], b[i]));
    const h = Math.round(Math.max(a[i], b[i]));
    if (h < 0 || l > dims[i] - 1) return null;
    lo[i] = Math.max(0, l);
    hi[i] = Math.min(dims[i] - 1, h);
  }
  return { lo, hi };
}

/** Every flat index inside an index-space box. */
export function* boxIndices(
  dims: readonly [number, number, number],
  a: Vec3,
  b: Vec3,
): Generator<number> {
  const box = clampBox(dims, a, b);
  if (!box) return;
  const [nx, ny] = dims;
  for (let k = box.lo[2]; k <= box.hi[2]; k++) {
    for (let j = box.lo[1]; j <= box.hi[1]; j++) {
      const row = (k * ny + j) * nx;
      for (let i = box.lo[0]; i <= box.hi[0]; i++) yield row + i;
    }
  }
}

/**
 * Every flat index inside the ELLIPSOID inscribed in an index-space box.
 *
 * The classic radiological ROI is an ellipse, not a rectangle: a rectangle dragged around a round
 * node includes its corners, which are background, and that drags the mean down and the SD up. The
 * two are offered side by side so the reader can see how much the shape is costing them.
 */
export function* ellipsoidIndices(
  dims: readonly [number, number, number],
  a: Vec3,
  b: Vec3,
): Generator<number> {
  const box = clampBox(dims, a, b);
  if (!box) return;
  // The ellipsoid is defined by the UNCLAMPED box, so clipping at the volume edge removes voxels
  // rather than reshaping the ellipse into something the reader did not draw.
  const c: Vec3 = [0, 0, 0], r: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    c[i] = (a[i] + b[i]) / 2;
    // Half the centre-to-centre distance PLUS half a voxel. The reader dragged from the middle of
    // one voxel to the middle of another and means the ellipse to contain both of them whole; a
    // radius of half the centre distance stops short and loses a shell of voxels all round,
    // which showed up as an inscribed sphere at 0.36 of its box instead of pi/6.
    r[i] = Math.abs(a[i] - b[i]) / 2 + 0.5;
  }
  const [nx, ny] = dims;
  for (let k = box.lo[2]; k <= box.hi[2]; k++) {
    const dz = (k - c[2]) / r[2];
    const z2 = dz * dz;
    if (z2 > 1) continue;
    for (let j = box.lo[1]; j <= box.hi[1]; j++) {
      const dy = (j - c[1]) / r[1];
      const zy2 = z2 + dy * dy;
      if (zy2 > 1) continue;
      const row = (k * ny + j) * nx;
      for (let i = box.lo[0]; i <= box.hi[0]; i++) {
        const dx = (i - c[0]) / r[0];
        if (zy2 + dx * dx <= 1) yield row + i;
      }
    }
  }
}

export type RegionShape = "box" | "ellipsoid";

export function regionIndices(
  shape: RegionShape,
  dims: readonly [number, number, number],
  a: Vec3,
  b: Vec3,
): Generator<number> {
  return shape === "ellipsoid" ? ellipsoidIndices(dims, a, b) : boxIndices(dims, a, b);
}

/** Statistics over a box or ellipsoid given in INDEX space. */
export function regionStats(
  shape: RegionShape,
  data: ArrayLike<number>,
  dims: readonly [number, number, number],
  spacing: Vec3,
  a: Vec3,
  b: Vec3,
  scale = 1,
): RegionStats {
  const vox = Math.abs(spacing[0] * spacing[1] * spacing[2]);
  return statsOver(data, regionIndices(shape, dims, a, b), vox, scale);
}
