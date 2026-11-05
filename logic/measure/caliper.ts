// Hand-placed calipers: the ruler and the bidimensional cross every reading workstation has.
//
// Distinct from logic/pet/recist.ts, which DERIVES the bidimensional axes from a segmentation.
// This is the manual tool -- the reader drags the long axis across a node and the short axis is
// offered perpendicular to it, which is what RECIST requires and what a freehand second line
// quietly fails to be.

import type { Vec3 } from "../../render/mat4.ts";

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3) => Math.sqrt(dot(a, a));
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vec3): Vec3 => {
  const n = norm(a);
  return n > 0 ? mul(a, 1 / n) : [0, 0, 0];
};

/** Straight-line distance in millimetres, given RAS endpoints. */
export const lineLengthMm = (a: Vec3, b: Vec3): number => norm(sub(a, b));

/** Midpoint of a segment. */
export const midpoint = (a: Vec3, b: Vec3): Vec3 => mul(add(a, b), 0.5);

/**
 * The in-plane direction perpendicular to a→b.
 *
 * `planeNormal` is the normal of the slice the reader is working in, so the result stays in the
 * plane they can see. Without it "perpendicular" in 3D is a whole circle of directions and the
 * short axis would wander out of the image.
 */
export function perpendicularInPlane(a: Vec3, b: Vec3, planeNormal: Vec3): Vec3 {
  const d = unit(sub(b, a));
  const p = cross(planeNormal, d);
  const n = norm(p);
  // Degenerate only when the long axis is along the view normal, i.e. invisible in this plane.
  return n > 1e-9 ? mul(p, 1 / n) : [0, 0, 0];
}

export interface Bidimensional {
  longMm: number;
  shortMm: number;
  /** longMm x shortMm, cm^2 -- the WHO product, still reported by some protocols. */
  productCm2: number;
  /** Angle between the two axes. 90 by construction when the short axis is built here; a reader
   *  who drags it off-perpendicular should be told rather than silently scored. */
  angleDeg: number;
  /** RECIST 1.1 reports the SHORT axis for a lymph node and the LONG axis for other lesions. */
  recistMm: number;
  recistAxis: "short" | "long";
}

export type LesionKind = "node" | "lesion";

/** Angle between two directions, in degrees. */
export function angleBetweenDeg(u: Vec3, v: Vec3): number {
  const nu = norm(u), nv = norm(v);
  if (nu === 0 || nv === 0) return NaN;
  const c = Math.min(1, Math.max(-1, dot(u, v) / (nu * nv)));
  return (Math.acos(c) * 180) / Math.PI;
}

/**
 * Score a hand-placed bidimensional cross.
 *
 * The short axis is passed as its own pair of points rather than a length, because the reader can
 * drag its ends and the tool has to report what is actually on screen -- including the angle, so
 * a cross that has been pulled away from perpendicular says so instead of quietly reporting a
 * number that no longer means what RECIST means.
 */
export function bidimensional(
  longA: Vec3,
  longB: Vec3,
  shortA: Vec3,
  shortB: Vec3,
  kind: LesionKind = "node",
): Bidimensional {
  const longMm = lineLengthMm(longA, longB);
  const shortMm = lineLengthMm(shortA, shortB);
  const angleDeg = angleBetweenDeg(sub(longB, longA), sub(shortB, shortA));
  return {
    longMm,
    shortMm,
    productCm2: (longMm / 10) * (shortMm / 10),
    angleDeg,
    // RECIST 1.1: nodal lesions are measured on the SHORT axis, everything else on the long.
    recistMm: kind === "node" ? shortMm : longMm,
    recistAxis: kind === "node" ? "short" : "long",
  };
}

/**
 * A short axis perpendicular to the long one, centred on it, as a starting point for the reader.
 *
 * Half the long axis is the conventional first guess and is almost always wrong, but it is
 * perpendicular and centred, which are the two properties that are tedious to achieve by hand.
 */
export function suggestShortAxis(
  longA: Vec3,
  longB: Vec3,
  planeNormal: Vec3,
  lengthMm?: number,
): [Vec3, Vec3] {
  const c = midpoint(longA, longB);
  const p = perpendicularInPlane(longA, longB, planeNormal);
  const half = (lengthMm ?? lineLengthMm(longA, longB) / 2) / 2;
  return [add(c, mul(p, -half)), add(c, mul(p, half))];
}

/** Keep a dragged short-axis endpoint on the perpendicular through the long axis's midpoint. */
export function snapToPerpendicular(
  longA: Vec3,
  longB: Vec3,
  planeNormal: Vec3,
  dragged: Vec3,
): [Vec3, Vec3] {
  const c = midpoint(longA, longB);
  const p = perpendicularInPlane(longA, longB, planeNormal);
  const half = Math.abs(dot(sub(dragged, c), p));
  return [add(c, mul(p, -half)), add(c, mul(p, half))];
}
