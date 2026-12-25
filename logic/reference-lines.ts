// Where one reslice plane cuts another, in the second one's view coordinates.
//
// Reference lines are on every reading workstation and are the cheapest way to know what a coronal
// is actually showing: without them a reader scrolling the sagittal has no idea which part of the
// coronal they are looking through.
//
// Pure geometry over a sampling callback, so it is testable without a GPU and works for any view
// whose screen-to-world map is affine -- which a reslice is, including an oblique one.

import type { Vec3 } from "../render/mat4.ts";

export interface ViewLine {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * The line where the plane `dot(x, normal) = offset` crosses a view.
 *
 * `sample(u, v)` maps the view's normalised coordinates to RAS. The composition
 * `f(u,v) = dot(sample(u,v), normal)` is affine, so three samples determine it exactly and the
 * crossing is the straight line `f = offset`, clipped to the unit square. Null when the planes are
 * parallel, or when the crossing falls outside the view.
 */
export function planeCrossing(
  sample: (u: number, v: number) => Vec3,
  normal: Vec3,
  offset: number,
): ViewLine | null {
  const f00 = dot(sample(0, 0), normal);
  const f10 = dot(sample(1, 0), normal);
  const f01 = dot(sample(0, 1), normal);
  const a = f10 - f00;              // df/du
  const b = f01 - f00;              // df/dv
  const c = f00 - offset;           // f(0,0) - target
  // Parallel planes: f is constant over the view, so either everywhere or nowhere.
  const scale = Math.max(Math.abs(a), Math.abs(b));
  if (scale < 1e-9) return null;

  // Intersect a*u + b*v + c = 0 with the four edges of the unit square, keeping the entry and
  // exit points. Clipping this way rather than extending a parametrised line avoids the
  // degenerate cases at exactly horizontal and vertical.
  const hits: { u: number; v: number }[] = [];
  const push = (u: number, v: number) => {
    if (u < -1e-9 || u > 1 + 1e-9 || v < -1e-9 || v > 1 + 1e-9) return;
    const cu = Math.min(1, Math.max(0, u)), cv = Math.min(1, Math.max(0, v));
    // Two edges meet at each corner, so the same point can arrive twice.
    if (hits.some((h) => Math.abs(h.u - cu) < 1e-7 && Math.abs(h.v - cv) < 1e-7)) return;
    hits.push({ u: cu, v: cv });
  };
  if (Math.abs(b) > 1e-12) {
    push(0, -c / b);                     // u = 0
    push(1, -(a + c) / b);               // u = 1
  }
  if (Math.abs(a) > 1e-12) {
    push(-c / a, 0);                     // v = 0
    push(-(b + c) / a, 1);               // v = 1
  }
  if (hits.length < 2) return null;
  // More than two can only come from floating-point near-corner duplicates; the extremes are the
  // segment either way.
  let best: ViewLine | null = null, bestD = -1;
  for (let i = 0; i < hits.length; i++) {
    for (let j = i + 1; j < hits.length; j++) {
      const d = (hits[i].u - hits[j].u) ** 2 + (hits[i].v - hits[j].v) ** 2;
      if (d > bestD) {
        bestD = d;
        best = { u0: hits[i].u, v0: hits[i].v, u1: hits[j].u, v1: hits[j].v };
      }
    }
  }
  return bestD > 1e-12 ? best : null;
}
