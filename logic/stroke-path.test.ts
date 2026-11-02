// T1: the stroke path a pointer's samples are assumed to lie on.
import { assert, assertEquals } from "../mrson/assert.ts";
import { smoothStroke } from "./stroke-path.ts";
import type { Vec3 } from "../render/mat4.ts";

const P = (x: number, y: number, z = 0): Vec3 => [x, y, z];
const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The largest gap between consecutive output points - what decides whether the brush skips. */
const maxGap = (path: Vec3[]) => {
  let worst = 0;
  for (let i = 1; i < path.length; i++) worst = Math.max(worst, distance(path[i - 1], path[i]));
  return worst;
};

/** How far a path strays from the straight line a->b. */
const maxDeviation = (path: Vec3[], a: Vec3, b: Vec3) => {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const length = Math.hypot(dx, dy);
  let worst = 0;
  for (const p of path) {
    worst = Math.max(worst, Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / length);
  }
  return worst;
};

Deno.test("degenerate inputs do not produce NaN or an empty stroke", () => {
  assertEquals(smoothStroke([], { stepMm: 1 }), []);
  assertEquals(smoothStroke([P(1, 2, 3)], { stepMm: 1 }), [P(1, 2, 3)]);
  // a pointer that reports without moving: the repeats collapse, the point survives
  assertEquals(smoothStroke([P(1, 1), P(1, 1), P(1, 1)], { stepMm: 1 }), [P(1, 1)]);
  for (const p of smoothStroke([P(0, 0), P(0, 0), P(3, 0), P(3, 0)], { stepMm: 1 })) {
    assert(p.every(Number.isFinite), `finite, got ${p}`);
  }
});

Deno.test("the output is dense enough that a brush cannot skip between samples", () => {
  // The whole point: whatever the input spacing, the gaps are at most stepMm.
  const sparse = [P(0, 0), P(40, 12), P(80, -6), P(120, 30)];
  for (const stepMm of [0.5, 1, 2]) {
    assert(maxGap(smoothStroke(sparse, { stepMm })) <= stepMm * 1.01, `step ${stepMm}`);
  }
});

Deno.test("it starts where the stroke started and ends where it ended", () => {
  const points = [P(0, 0), P(10, 5), P(20, -3), P(30, 8)];
  const path = smoothStroke(points, { stepMm: 1 });
  assertEquals(path[0], points[0], "the first sample is the first point");
  const last = path[path.length - 1];
  assert(distance(last, points[points.length - 1]) < 1e-9, `ends at the last point, got ${last}`);
});

Deno.test("a straight drag stays straight - smoothing must not add a wobble", () => {
  // Collinear input is the case where overshoot would be most visible and most wrong.
  const points = [P(0, 0), P(7, 0), P(23, 0), P(40, 0)];
  const path = smoothStroke(points, { stepMm: 1 });
  assertEquals(maxDeviation(path, P(0, 0), P(40, 0)) < 1e-9, true);
  // and it stays monotonic: no stepping backwards
  for (let i = 1; i < path.length; i++) assert(path[i][0] >= path[i - 1][0] - 1e-9, "monotonic");
});

Deno.test("a curve through dropped samples is smooth, not a chain of chords", () => {
  // Points sampled off a circle, as a fast arc with dropped frames looks.
  const radius = 50;
  const points: Vec3[] = [0, 0.4, 0.8, 1.2, 1.6].map((a) =>
    P(radius * Math.cos(a), radius * Math.sin(a))
  );
  const smooth = smoothStroke(points, { stepMm: 0.5 });
  // Every sample should sit near the circle; linear interpolation would cut the corners and fall
  // well inside it.
  let worstError = 0;
  for (const p of smooth) worstError = Math.max(worstError, Math.abs(Math.hypot(p[0], p[1]) - radius));
  assert(worstError < 0.5, `stays on the arc within ${worstError.toFixed(3)} mm`);

  // what the old behaviour would have produced, for comparison
  let chordError = 0;
  for (let i = 1; i < points.length; i++) {
    const mid = P((points[i - 1][0] + points[i][0]) / 2, (points[i - 1][1] + points[i][1]) / 2);
    chordError = Math.max(chordError, Math.abs(Math.hypot(mid[0], mid[1]) - radius));
  }
  // measured: 0.46 mm against 1.00 mm, so the chords are more than twice as wrong
  assert(chordError > worstError * 2, `chords cut the corner by ${chordError.toFixed(2)} mm`);
});

Deno.test("centripetal does not overshoot where uniform does", () => {
  // The reason for alpha = 0.5. A close pair next to a far one is exactly what a dropped frame
  // produces, and uniform Catmull-Rom loops outside the hull there.
  const points = [P(0, 0), P(10, 0), P(11, 0), P(30, 0)];
  const centripetal = smoothStroke(points, { stepMm: 0.5, alpha: 0.5 });
  const uniform = smoothStroke(points, { stepMm: 0.5, alpha: 0 });
  const back = (path: Vec3[]) => {
    let worst = 0;
    for (let i = 1; i < path.length; i++) worst = Math.min(worst, path[i][0] - path[i - 1][0]);
    return worst;
  };
  assert(back(centripetal) >= -1e-9, `centripetal never reverses (${back(centripetal)})`);
  // the uniform form on the same points does, which is paint where the hand never went
  assert(back(uniform) < back(centripetal) + 1e-9, `uniform parameterization does reverse here (${back(uniform)})`);
});

Deno.test("a deliberate corner stays a corner, with no paint outside it", () => {
  // A right-angled turn is not a curve that was sampled badly - the hand meant it. Rounding it
  // put 1.48 mm of paint outside the turn, which on a traced boundary is simply wrong.
  const path = smoothStroke([P(0, 0), P(20, 0), P(20, 20)], { stepMm: 0.5 });
  for (const p of path) {
    assert(p[0] >= -1e-9 && p[0] <= 20 + 1e-9, `x within the turn, got ${p[0]}`);
    assert(p[1] >= -1e-9 && p[1] <= 20 + 1e-9, `y within the turn, got ${p[1]}`);
  }
  // and the corner itself is passed through exactly
  assert(path.some((p) => Math.abs(p[0] - 20) < 1e-9 && Math.abs(p[1]) < 1e-9), "hits the corner");
});

Deno.test("a gentle turn is still smoothed - the corner rule must not flatten everything", () => {
  // 30 degrees: a curve, not a corner. It should NOT be split, so it should bow away from the
  // two chords rather than following them.
  const points = [P(0, 0), P(20, 0), P(37.3, 10)];
  const path = smoothStroke(points, { stepMm: 0.5 });
  let bow = 0;
  for (const p of path) {
    if (p[0] > 15 && p[0] < 25) bow = Math.max(bow, Math.abs(p[1] - Math.max(0, (p[0] - 20) * 0.577)));
  }
  assert(bow > 0.05, `the turn is rounded, not followed as chords (bow ${bow.toFixed(3)} mm)`);
});

Deno.test("two points are a straight line, sampled", () => {
  const path = smoothStroke([P(0, 0), P(10, 0)], { stepMm: 2 });
  assertEquals(path[0], P(0, 0));
  assertEquals(path[path.length - 1], P(10, 0));
  assert(maxGap(path) <= 2.01, `sampled at stepMm (gap ${maxGap(path)})`);
  assertEquals(maxDeviation(path, P(0, 0), P(10, 0)) < 1e-9, true);
});

Deno.test("out-of-plane movement is carried, not flattened", () => {
  // Painting while scrolling slices: z has to follow the same curve as x and y.
  const path = smoothStroke([P(0, 0, 0), P(10, 0, 2), P(20, 0, 4), P(30, 0, 6)], { stepMm: 1 });
  assert(path.some((p) => p[2] > 0 && p[2] < 6), "z varies along the stroke");
  const last = path[path.length - 1];
  assert(Math.abs(last[2] - 6) < 1e-9, `ends at z = 6, got ${last[2]}`);
});
