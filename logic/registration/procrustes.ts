// Rigid alignment from corresponding points, by Horn's quaternion method.
//
// The intended points are ORGAN CENTROIDS from a segmentation, which is why this is worth having
// over an intensity-based registration: fitting a rigid body to anatomy is inherently pose- and
// contrast-independent, it is closed form rather than iterative, and it can be told to ignore the
// limbs -- the parts that move most between scans and matter least to a nodal read.
//
// Horn (1987) rather than Kabsch/SVD on purpose. The optimal rotation falls out as the principal
// eigenvector of a symmetric 4x4, and a quaternion CANNOT represent a reflection, so the
// degenerate case that forces Kabsch to patch the sign of det(R) simply cannot arise here.
//
// Nothing in this file resamples anything. The result is a transform to compose with a volume's
// ijkToRAS for DISPLAY; a measurement must still be taken on the native grid, which is what EANM
// requires and what keeps the numbers defensible.

import type { Vec3 } from "../../render/mat4.ts";

export interface PointPair {
  /** Point in the MOVING volume's space. */
  a: Vec3;
  /** The corresponding point in the FIXED volume's space. */
  b: Vec3;
  /** Relative confidence. Defaults to 1. A centroid from a large, well-segmented organ deserves
   *  more say than one from a sliver of bowel. */
  w?: number;
  /** For reporting which correspondences fit badly. */
  label?: string;
}

export interface RigidFit {
  /** 4x4 ROW-major, mapping a point in A's space to B's space. Row-major to match ijkToRAS. */
  matrix: number[];
  /** Rotation angle in degrees -- a quick sanity number for the reader. */
  rotationDeg: number;
  translationMm: Vec3;
  /** Weighted RMS of the residuals, mm. */
  rmsMm: number;
  /** Per-pair residual after the fit, worst first. The useful diagnostic: one organ with a large
   *  residual is usually a segmentation failure, not a registration failure. */
  residuals: { label?: string; mm: number }[];
  n: number;
}

/** Eigen-decomposition of a symmetric 4x4 by cyclic Jacobi. Returns eigenvalues and the matching
 *  eigenvectors as columns. Small, exact enough, and with no dependency. */
function jacobiEigen4(Ain: number[]): { values: number[]; vectors: number[] } {
  const A = Ain.slice();
  const V = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let sweep = 0; sweep < 64; sweep++) {
    let off = 0;
    for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) off += A[p * 4 + q] ** 2;
    if (off < 1e-24) break;
    for (let p = 0; p < 4; p++) {
      for (let q = p + 1; q < 4; q++) {
        const apq = A[p * 4 + q];
        if (Math.abs(apq) < 1e-30) continue;
        const theta = (A[q * 4 + q] - A[p * 4 + p]) / (2 * apq);
        const tt = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(tt * tt + 1), s = tt * c;
        for (let k = 0; k < 4; k++) {
          const akp = A[k * 4 + p], akq = A[k * 4 + q];
          A[k * 4 + p] = c * akp - s * akq;
          A[k * 4 + q] = s * akp + c * akq;
        }
        for (let k = 0; k < 4; k++) {
          const apk = A[p * 4 + k], aqk = A[q * 4 + k];
          A[p * 4 + k] = c * apk - s * aqk;
          A[q * 4 + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 4; k++) {
          const vkp = V[k * 4 + p], vkq = V[k * 4 + q];
          V[k * 4 + p] = c * vkp - s * vkq;
          V[k * 4 + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: [A[0], A[5], A[10], A[15]], vectors: V };
}

/** The optimal rigid transform taking every `a` onto its `b`.
 *
 *  Returns null for fewer than three pairs, or for points that are collinear -- in both cases the
 *  rotation is not determined, and returning a confident wrong answer would be worse than
 *  returning none. */
export function rigidFit(pairs: PointPair[]): RigidFit | null {
  const pts = pairs.filter((p) => (p.w ?? 1) > 0);
  if (pts.length < 3) return null;

  let W = 0;
  const ca: Vec3 = [0, 0, 0], cb: Vec3 = [0, 0, 0];
  for (const p of pts) {
    const w = p.w ?? 1;
    W += w;
    for (let i = 0; i < 3; i++) { ca[i] += w * p.a[i]; cb[i] += w * p.b[i]; }
  }
  if (W <= 0) return null;
  for (let i = 0; i < 3; i++) { ca[i] /= W; cb[i] /= W; }

  // Cross-covariance S = sum w (a - ca)(b - cb)^T, and the spread of A, to catch collinearity.
  const S = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const cov = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const p of pts) {
    const w = p.w ?? 1;
    const u = [p.a[0] - ca[0], p.a[1] - ca[1], p.a[2] - ca[2]];
    const v = [p.b[0] - cb[0], p.b[1] - cb[1], p.b[2] - cb[2]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      S[i * 3 + j] += w * u[i] * v[j];
      cov[i * 3 + j] += w * u[i] * u[j];
    }
  }
  // Degenerate (collinear or coincident) point sets have a near-singular covariance.
  const det3 = (m: number[]) =>
    m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const scale = Math.max(1e-12, (cov[0] + cov[4] + cov[8]) / 3);
  if (Math.abs(det3(cov)) < 1e-9 * scale ** 3) return null;

  const [Sxx, Sxy, Sxz, Syx, Syy, Syz, Szx, Szy, Szz] = S;
  const N = [
    Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx,
    Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz,
    Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy,
    Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz,
  ];
  const { values, vectors } = jacobiEigen4(N);
  let best = 0;
  for (let i = 1; i < 4; i++) if (values[i] > values[best]) best = i;
  let [q0, q1, q2, q3] = [vectors[best], vectors[4 + best], vectors[8 + best], vectors[12 + best]];
  const qn = Math.hypot(q0, q1, q2, q3);
  if (!(qn > 0)) return null;
  q0 /= qn; q1 /= qn; q2 /= qn; q3 /= qn;

  const R = [
    q0 * q0 + q1 * q1 - q2 * q2 - q3 * q3, 2 * (q1 * q2 - q0 * q3), 2 * (q1 * q3 + q0 * q2),
    2 * (q2 * q1 + q0 * q3), q0 * q0 - q1 * q1 + q2 * q2 - q3 * q3, 2 * (q2 * q3 - q0 * q1),
    2 * (q3 * q1 - q0 * q2), 2 * (q3 * q2 + q0 * q1), q0 * q0 - q1 * q1 - q2 * q2 + q3 * q3,
  ];
  const t: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) t[i] = cb[i] - (R[i * 3] * ca[0] + R[i * 3 + 1] * ca[1] + R[i * 3 + 2] * ca[2]);

  const matrix = [
    R[0], R[1], R[2], t[0],
    R[3], R[4], R[5], t[1],
    R[6], R[7], R[8], t[2],
    0, 0, 0, 1,
  ];

  let sum = 0;
  const residuals: { label?: string; mm: number }[] = [];
  for (const p of pts) {
    const m = applyRigidToPoint(matrix, p.a);
    const d = Math.hypot(m[0] - p.b[0], m[1] - p.b[1], m[2] - p.b[2]);
    residuals.push({ label: p.label, mm: d });
    sum += (p.w ?? 1) * d * d;
  }
  residuals.sort((x, y) => y.mm - x.mm);

  return {
    matrix,
    rotationDeg: 2 * Math.acos(Math.min(1, Math.abs(q0))) * 180 / Math.PI,
    translationMm: t,
    rmsMm: Math.sqrt(sum / W),
    residuals,
    n: pts.length,
  };
}

/** Apply a row-major 4x4 to a point. */
export function applyRigidToPoint(m: number[], p: Vec3): Vec3 {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

/** Row-major 4x4 multiply, `a` then applied to `b`'s output: (a . b). */
export function composeRowMajor(a: number[], b: number[]): number[] {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c];
      o[r * 4 + c] = s;
    }
  }
  return o;
}

/** The ijkToRAS a moving volume should be DISPLAYED with, once registered to a fixed one.
 *
 *  Keep the original for measurement. Composing here rather than resampling is the whole point:
 *  the voxels are never touched, so SUVmax is still read off the values the scanner produced. */
export const registeredIjkToRAS = (ijkToRAS: number[], fit: RigidFit): number[] =>
  composeRowMajor(fit.matrix, ijkToRAS);

/** Invert a rigid 4x4 (row-major). The rotation is orthonormal, so this is exact. */
export function invertRigid(m: number[]): number[] {
  const R = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const t = [m[3], m[7], m[11]];
  // R^T, and -R^T t
  const ti = [
    -(R[0] * t[0] + R[3] * t[1] + R[6] * t[2]),
    -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]),
    -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2]),
  ];
  return [
    R[0], R[3], R[6], ti[0],
    R[1], R[4], R[7], ti[1],
    R[2], R[5], R[8], ti[2],
    0, 0, 0, 1,
  ];
}

export interface Centroid {
  label: number;
  /** RAS millimetres. */
  center: Vec3;
  voxels: number;
}

/** Centroid of every label present, in RAS. `ijkToRAS` is row-major.
 *
 *  Labels smaller than `minVoxels` are dropped: a 20-voxel sliver's centroid is noise, and a bad
 *  correspondence costs more than a missing one. */
export function labelCentroids(
  labels: ArrayLike<number>,
  dims: [number, number, number],
  ijkToRAS: number[],
  minVoxels = 50,
): Map<number, Centroid> {
  const [nx, ny, nz] = dims;
  const sum = new Map<number, { x: number; y: number; z: number; n: number }>();
  let idx = 0;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++, idx++) {
        const v = labels[idx];
        if (!v) continue;
        let a = sum.get(v);
        if (!a) sum.set(v, a = { x: 0, y: 0, z: 0, n: 0 });
        a.x += i; a.y += j; a.z += k; a.n++;
      }
    }
  }
  const out = new Map<number, Centroid>();
  for (const [label, a] of sum) {
    if (a.n < minVoxels) continue;
    out.set(label, {
      label,
      center: applyRigidToPoint(ijkToRAS, [a.x / a.n, a.y / a.n, a.z / a.n]),
      voxels: a.n,
    });
  }
  return out;
}

/** Correspondences for every label present in BOTH, weighted by how much evidence each carries.
 *
 *  Weight is the smaller of the two voxel counts, so a structure segmented well in one study and
 *  poorly in the other is down-weighted automatically rather than needing a rule. */
export function pairCentroids(
  moving: Map<number, Centroid>,
  fixed: Map<number, Centroid>,
  include?: (label: number) => boolean,
  names?: Record<number, string>,
): PointPair[] {
  const out: PointPair[] = [];
  for (const [label, m] of moving) {
    const f = fixed.get(label);
    if (!f) continue;
    if (include && !include(label)) continue;
    out.push({ a: m.center, b: f.center, w: Math.min(m.voxels, f.voxels), label: names?.[label] ?? String(label) });
  }
  return out;
}


// ── locally-weighted fitting ───────────────────────────────────────────────────────────────────
//
// A single rigid transform cannot absorb arms-up-vs-down, breath-hold and neck flexion across a
// whole-body field of view. Rather than hide that in a deformable warp -- which would move the
// voxels and invalidate every SUV read from them -- the reader gets the alignment that is correct
// WHERE THEY ARE LOOKING, and can see it change as they move.
//
// "Derived from the nearest segment" cannot be taken literally: one centroid determines a
// translation and nothing about rotation, and two are collinear. So the nearest segment DOMINATES
// rather than decides -- weights fall off as a Gaussian in distance from the query point, and the
// neighbours that remain are what keep the rotation determined. It also makes the result vary
// smoothly under a drag instead of jumping each time a different organ becomes nearest.

export interface LocalFitOptions {
  /** Gaussian falloff in mm. Smaller is more local and less stable. */
  sigma?: number;
  /** Widen sigma and retry while the fit is degenerate, up to this many times. */
  retries?: number;
}

export interface LocalRigidFit extends RigidFit {
  /** The segment that carried the most weight -- what to name in the UI. */
  dominant?: string;
  /** Effective number of correspondences, sum(w)^2 / sum(w^2). Tells the reader how local the
   *  fit actually is: near 3 it is barely determined, near n it is the global fit. */
  effective: number;
  /** The falloff actually used, after any widening. */
  sigmaMm: number;
}

/** Default falloff. About the scale of one abdominal organ plus its neighbours, which is the
 *  region over which a single rigid transform is a fair description of how anatomy moved. */
export const DEFAULT_LOCAL_SIGMA_MM = 120;

/**
 * The rigid transform that best aligns anatomy NEAR `at`.
 *
 * `at` is a point in the FIXED study's space -- the coordinates the reader is pointing at -- so
 * distances are measured to each correspondence's fixed-side centroid.
 */
export function localRigidFit(
  pairs: PointPair[],
  at: Vec3,
  opts: LocalFitOptions = {},
): LocalRigidFit | null {
  const requested = opts.sigma ?? DEFAULT_LOCAL_SIGMA_MM;
  const retries = opts.retries ?? 5;

  // Widening has to be driven by the DATA, not by a fixed multiplier: organs are tens of
  // millimetres apart, so doubling a 1 mm sigma a few times is still far too small to reach a
  // second correspondence. Each retry instead jumps sigma to the distance of the k-th nearest
  // correspondence, which reaches enough of them immediately.
  const dists = pairs
    .map((p) => Math.hypot(p.b[0] - at[0], p.b[1] - at[1], p.b[2] - at[2]))
    .sort((x, y) => x - y);
  const widen = (attempt: number): number => {
    if (attempt === 0) return requested;
    const k = Math.min(dists.length - 1, 2 + attempt * 2);
    return Math.max(requested, dists[k] || requested * 2, 1e-6);
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    const sigma = widen(attempt);
    const two = 2 * sigma * sigma;
    let sw = 0, sw2 = 0, bestW = -1, dominant: string | undefined;
    const weighted: PointPair[] = [];
    for (const p of pairs) {
      const d2 = (p.b[0] - at[0]) ** 2 + (p.b[1] - at[1]) ** 2 + (p.b[2] - at[2]) ** 2;
      const w = (p.w ?? 1) * Math.exp(-d2 / two);
      if (!(w > 0) || !Number.isFinite(w)) continue;
      weighted.push({ ...p, w });
      sw += w; sw2 += w * w;
      if (w > bestW) { bestW = w; dominant = p.label; }
    }
    if (weighted.length < 3) continue;
    const fit = rigidFit(weighted);
    if (!fit) continue;
    return {
      ...fit,
      dominant,
      effective: sw2 > 0 ? (sw * sw) / sw2 : 0,
      sigmaMm: sigma,
    };
  }
  // Nothing local was determined; the caller should fall back to the global fit rather than
  // show the reader an alignment that is not supported by the anatomy near them.
  return null;
}
