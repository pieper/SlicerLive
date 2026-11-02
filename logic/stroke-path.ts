// Turning the points a pointer actually delivered into the path the hand meant to draw.
//
// Pointer events arrive unevenly: the browser coalesces them, a busy frame drops them, and a fast
// hand outruns the sample rate. Joining what arrives with straight lines turns a smooth arc into a
// zigzag of chords, and the faster the stroke the worse it gets - exactly when the annotator is
// tracing a boundary quickly because they already know where it goes.
//
// So the samples are treated as points ON a smooth curve rather than as the curve itself, and the
// curve is resampled densely enough for the brush to leave no gaps.
//
// CENTRIPETAL Catmull-Rom (alpha = 0.5), not uniform. With unevenly spaced points - which is the
// only kind a dropped frame produces - the uniform form overshoots and can loop back on itself,
// putting paint where the hand never went. The centripetal parameterisation is the one that
// provably has no cusps or self-intersections [Yuksel et al. 2011], which is the property that
// matters when the output is a segmentation someone will train on.

import type { Vec3 } from "../render/mat4.ts";

export interface SmoothOptions {
  /** Distance between output samples, in the same units as the points. */
  stepMm: number;
  /**
   * Turn angle, in degrees, above which a point is treated as a CORNER the hand meant to make
   * rather than a curve to be rounded off. Default 60.
   *
   * Catmull-Rom interpolates its points but takes its direction at each one from the neighbours
   * on both sides, so at a sharp turn the incoming segment leans towards the outgoing one and
   * swings wide of the point - 1.48 mm outside a right-angled turn, measured, which is paint
   * outside the boundary being traced. Splitting the stroke there keeps the corner exact and
   * leaves every gentle turn smooth.
   */
  cornerDegrees?: number;
  /**
   * 0 = uniform, 0.5 = centripetal, 1 = chordal. The default is the one with the guarantee; it is
   * exposed so a test can show what the others do.
   */
  alpha?: number;
}

const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * Drop points that repeat. A pointer that does not move still reports, and a zero-length span
 * makes the centripetal knot spacing zero, which divides by zero.
 */
function distinct(points: Vec3[], epsilon: number): Vec3[] {
  const out: Vec3[] = [];
  for (const p of points) {
    if (!out.length || distance(out[out.length - 1], p) > epsilon) out.push(p);
  }
  return out;
}

/** Linear samples from a to b, excluding a, including b. */
function straight(a: Vec3, b: Vec3, stepMm: number, into: Vec3[]): void {
  const length = distance(a, b);
  const steps = Math.max(1, Math.ceil(length / stepMm));
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    into.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
  }
}

/** Barry-Goldman evaluation of the Catmull-Rom segment P1->P2, at parameter t in [t1, t2]. */
function evaluate(
  p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3,
  t0: number, t1: number, t2: number, t3: number,
  t: number,
): Vec3 {
  const mix = (a: Vec3, b: Vec3, wa: number, wb: number): Vec3 => [
    a[0] * wa + b[0] * wb,
    a[1] * wa + b[1] * wb,
    a[2] * wa + b[2] * wb,
  ];
  const a1 = mix(p0, p1, (t1 - t) / (t1 - t0), (t - t0) / (t1 - t0));
  const a2 = mix(p1, p2, (t2 - t) / (t2 - t1), (t - t1) / (t2 - t1));
  const a3 = mix(p2, p3, (t3 - t) / (t3 - t2), (t - t2) / (t3 - t2));
  const b1 = mix(a1, a2, (t2 - t) / (t2 - t0), (t - t0) / (t2 - t0));
  const b2 = mix(a2, a3, (t3 - t) / (t3 - t1), (t - t1) / (t3 - t1));
  return mix(b1, b2, (t2 - t) / (t2 - t1), (t - t1) / (t2 - t1));
}

/**
 * Resample a stroke along the smooth curve its points lie on.
 *
 * @param points what the pointer delivered, in order
 * @param options the output spacing, and the parameterisation
 * @returns points spaced at most `stepMm` apart, starting at the first input point
 */
export function smoothStroke(points: Vec3[], options: SmoothOptions): Vec3[] {
  const stepMm = Math.max(1e-6, options.stepMm);
  const alpha = options.alpha ?? 0.5;
  const all = distinct(points, stepMm * 1e-3);
  if (all.length === 0) return [];
  if (all.length === 1) return [all[0]];

  // A run is a stretch with no deliberate corner in it; each is smoothed on its own and they are
  // joined at the corner itself, which both runs pass through exactly.
  const out: Vec3[] = [all[0]];
  for (const pts of runs(all, Math.cos((options.cornerDegrees ?? 60) * Math.PI / 180))) {
    smoothRun(pts, stepMm, alpha, out);
  }
  return out;
}

/** Split at points where the stroke turns more sharply than `cosLimit` allows. */
function runs(points: Vec3[], cosLimit: number): Vec3[][] {
  const out: Vec3[][] = [];
  let start = 0;
  for (let i = 1; i + 1 < points.length; i++) {
    const a: Vec3 = [
      points[i][0] - points[i - 1][0],
      points[i][1] - points[i - 1][1],
      points[i][2] - points[i - 1][2],
    ];
    const b: Vec3 = [
      points[i + 1][0] - points[i][0],
      points[i + 1][1] - points[i][1],
      points[i + 1][2] - points[i][2],
    ];
    const la = Math.hypot(a[0], a[1], a[2]), lb = Math.hypot(b[0], b[1], b[2]);
    if (la === 0 || lb === 0) continue;
    const cos = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb);
    if (cos < cosLimit) {
      out.push(points.slice(start, i + 1));
      start = i;   // the corner belongs to both runs, so the path is unbroken
    }
  }
  out.push(points.slice(start));
  return out;
}

/** Smooth one corner-free run, appending its samples (excluding its first point) to `out`. */
function smoothRun(pts: Vec3[], stepMm: number, alpha: number, out: Vec3[]): void {
  if (pts.length < 2) return;
  if (pts.length === 2) {
    straight(pts[0], pts[1], stepMm, out);
    return;
  }

  // Each interior segment needs a neighbour on both sides; the ends duplicate their own. The
  // duplicate sits at zero distance, which would make the centripetal knot span zero - but the
  // two points it is blended between are then identical, so the blend returns that point whatever
  // the weights are, and the span is floored only to keep the arithmetic finite. Reflecting a
  // phantom point instead was tried and fitted a traced arc measurably worse.
  const padded = [pts[0], ...pts, pts[pts.length - 1]];
  const knots = [0];
  for (let i = 1; i < padded.length; i++) {
    const span = Math.pow(Math.max(distance(padded[i - 1], padded[i]), stepMm * 1e-3), alpha);
    knots.push(knots[i - 1] + span);
  }

  for (let i = 1; i + 2 < padded.length; i++) {
    const [p0, p1, p2, p3] = [padded[i - 1], padded[i], padded[i + 1], padded[i + 2]];
    const [t0, t1, t2, t3] = [knots[i - 1], knots[i], knots[i + 1], knots[i + 2]];
    // The curve is at least as long as the chord, so sample against the chord and round up. The
    // brush is idempotent, so oversampling costs a little time and nothing else.
    const steps = Math.max(1, Math.ceil((distance(p1, p2) / stepMm) * 1.5));
    for (let s = 1; s <= steps; s++) {
      out.push(evaluate(p0, p1, p2, p3, t0, t1, t2, t3, t1 + ((t2 - t1) * s) / steps));
    }
  }
}

/**
 * How much of the previous batch a caller must resend for the curve to be continuous.
 *
 * A stroke arrives in batches. The segment between two points depends on the point before and the
 * point after, so a batch that starts where the last one ended still produces a different curve
 * near the join than one stroke would have. Resending this many trailing points removes the seam;
 * re-stamping them is free, because painting a voxel it already holds is a no-op.
 */
export const STROKE_OVERLAP = 2;
