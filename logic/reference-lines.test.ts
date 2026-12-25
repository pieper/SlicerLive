import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { planeCrossing } from "./reference-lines.ts";
import type { Vec3 } from "../render/mat4.ts";

// An axial view spanning x in [-100,100] (u) and y in [-100,100] (v), at z = 0.
const axial = (u: number, v: number): Vec3 => [-100 + 200 * u, -100 + 200 * v, 0];

Deno.test("a sagittal plane cuts an axial view as a vertical line", () => {
  // Sagittal = constant x. x = 0 is the middle of the view, so u = 0.5 throughout.
  const line = planeCrossing(axial, [1, 0, 0], 0)!;
  assertAlmostEquals(line.u0, 0.5, 1e-9);
  assertAlmostEquals(line.u1, 0.5, 1e-9);
  // and it spans the full height
  assertAlmostEquals(Math.min(line.v0, line.v1), 0, 1e-9);
  assertAlmostEquals(Math.max(line.v0, line.v1), 1, 1e-9);
});

Deno.test("a coronal plane cuts an axial view as a horizontal line", () => {
  const line = planeCrossing(axial, [0, 1, 0], 50)!;   // y = 50 -> v = 0.75
  assertAlmostEquals(line.v0, 0.75, 1e-9);
  assertAlmostEquals(line.v1, 0.75, 1e-9);
  assertAlmostEquals(Math.min(line.u0, line.u1), 0, 1e-9);
  assertAlmostEquals(Math.max(line.u0, line.u1), 1, 1e-9);
});

Deno.test("a parallel plane has no crossing", () => {
  // Axial cut by another axial: f is constant over the view.
  assertEquals(planeCrossing(axial, [0, 0, 1], 0), null);
  assertEquals(planeCrossing(axial, [0, 0, 1], 25), null);
});

Deno.test("a plane outside the view is not drawn", () => {
  assertEquals(planeCrossing(axial, [1, 0, 0], 500), null);
  assertEquals(planeCrossing(axial, [1, 0, 0], -500), null);
});

Deno.test("a plane exactly on the edge still yields a line, not a point", () => {
  const line = planeCrossing(axial, [1, 0, 0], -100);   // u = 0
  assertEquals(line !== null, true);
  assertAlmostEquals(line!.u0, 0, 1e-9);
  assertAlmostEquals(Math.abs(line!.v1 - line!.v0), 1, 1e-9);
});

Deno.test("an oblique plane gives a diagonal clipped to the view", () => {
  // x + y = 0 passes through the centre at 45 degrees, corner to corner.
  const line = planeCrossing(axial, [1, 1, 0], 0)!;
  const us = [line.u0, line.u1].sort((a, b) => a - b);
  const vs = [line.v0, line.v1].sort((a, b) => a - b);
  assertAlmostEquals(us[0], 0, 1e-9);
  assertAlmostEquals(us[1], 1, 1e-9);
  assertAlmostEquals(vs[0], 0, 1e-9);
  assertAlmostEquals(vs[1], 1, 1e-9);
  // and it is the anti-diagonal: u small pairs with v large
  const p0 = line.u0 < 0.5 ? line : { u0: line.u1, v0: line.v1 };
  assertAlmostEquals(p0.v0, 1, 1e-9);
});

Deno.test("the normal need not be a unit vector", () => {
  const a = planeCrossing(axial, [1, 0, 0], 0)!;
  const b = planeCrossing(axial, [3, 0, 0], 0)!;
  assertAlmostEquals(a.u0, b.u0, 1e-9);
});
