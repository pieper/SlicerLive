// Horizontal runs of a 3D mask on one slice, as pairs of RAS endpoints.
//
// For drawing a segmentation over a reslice without a texture. Runs rather than per-voxel squares
// because a lesion is a few hundred runs and tens of thousands of voxels, and because a run drawn
// between two RAS points goes through the same affine map the image does -- so the overlay lands
// on the anatomy in every plane, and stays right when the study is displayed through a
// registration, which anything drawn in pixel space would not.

import type { Vec3 } from "../../render/mat4.ts";

export interface GriddedMaskRAS {
  mask: ArrayLike<number>;
  dims: [number, number, number];
  /** Row-major ijk -> RAS. */
  ijkToRAS: number[];
}

/** RAS of a voxel centre. */
export function ijkToRas(m: number[], i: number, j: number, k: number): Vec3 {
  return [
    m[0] * i + m[1] * j + m[2] * k + m[3],
    m[4] * i + m[5] * j + m[6] * k + m[7],
    m[8] * i + m[9] * j + m[10] * k + m[11],
  ];
}

/** Which index axis moves fastest along a given RAS axis, and its sign. */
export function axisForRas(m: number[], rasAxis: 0 | 1 | 2): { axis: 0 | 1 | 2; step: number } {
  let best: 0 | 1 | 2 = 0, mag = -1, step = 1;
  for (const c of [0, 1, 2] as const) {
    const v = m[rasAxis * 4 + c];
    if (Math.abs(v) > mag) {
      mag = Math.abs(v);
      best = c;
      step = Math.sign(v) || 1;
    }
  }
  return { axis: best, step };
}

/** Inverse of ijkToRAS applied to a point, assuming the 3x3 is invertible. */
export function rasToIjkPoint(m: number[], ras: Vec3): Vec3 | null {
  const a = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const det = a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) +
    a[2] * (a[3] * a[7] - a[4] * a[6]);
  if (!det) return null;
  const inv = [
    (a[4] * a[8] - a[5] * a[7]) / det, (a[2] * a[7] - a[1] * a[8]) / det, (a[1] * a[5] - a[2] * a[4]) / det,
    (a[5] * a[6] - a[3] * a[8]) / det, (a[0] * a[8] - a[2] * a[6]) / det, (a[2] * a[3] - a[0] * a[5]) / det,
    (a[3] * a[7] - a[4] * a[6]) / det, (a[1] * a[6] - a[0] * a[7]) / det, (a[0] * a[4] - a[1] * a[3]) / det,
  ];
  const d = [ras[0] - m[3], ras[1] - m[7], ras[2] - m[11]];
  return [
    inv[0] * d[0] + inv[1] * d[1] + inv[2] * d[2],
    inv[3] * d[0] + inv[4] * d[1] + inv[5] * d[2],
    inv[6] * d[0] + inv[7] * d[1] + inv[8] * d[2],
  ];
}

/**
 * Runs of set voxels on the slice through `focus` perpendicular to RAS axis `normalAxis`.
 *
 * Returns pairs of RAS points spanning each run from the first voxel's centre to the last's.
 * Empty when the slice falls outside the mask.
 */
export function sliceRuns(
  g: GriddedMaskRAS,
  focus: Vec3,
  normalAxis: 0 | 1 | 2,
): [Vec3, Vec3][] {
  const ijk = rasToIjkPoint(g.ijkToRAS, focus);
  if (!ijk) return [];
  const slice = axisForRas(g.ijkToRAS, normalAxis).axis;
  const sliceIdx = Math.round(ijk[slice]);
  if (sliceIdx < 0 || sliceIdx >= g.dims[slice]) return [];
  // The two index axes that remain, in their natural order; the first is the run direction.
  const rest = ([0, 1, 2] as const).filter((c) => c !== slice) as [0 | 1 | 2, 0 | 1 | 2];
  const [runAxis, rowAxis] = rest;
  const [nx, ny] = g.dims;
  const flat = (c: [number, number, number]) => (c[2] * ny + c[1]) * nx + c[0];

  const out: [Vec3, Vec3][] = [];
  const cur: [number, number, number] = [0, 0, 0];
  cur[slice] = sliceIdx;
  for (let row = 0; row < g.dims[rowAxis]; row++) {
    cur[rowAxis] = row;
    let start = -1;
    for (let r = 0; r <= g.dims[runAxis]; r++) {
      cur[runAxis] = r;
      const on = r < g.dims[runAxis] && !!g.mask[flat(cur)];
      if (on && start < 0) start = r;
      if (!on && start >= 0) {
        const a: [number, number, number] = [...cur];
        const b: [number, number, number] = [...cur];
        a[runAxis] = start;
        b[runAxis] = r - 1;
        out.push([
          ijkToRas(g.ijkToRAS, a[0], a[1], a[2]),
          ijkToRas(g.ijkToRAS, b[0], b[1], b[2]),
        ]);
        start = -1;
      }
    }
  }
  return out;
}
