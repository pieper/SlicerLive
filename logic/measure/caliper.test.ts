import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import {
  angleBetweenDeg,
  bidimensional,
  lineLengthMm,
  midpoint,
  perpendicularInPlane,
  snapToPerpendicular,
  suggestShortAxis,
} from "./caliper.ts";

const AX: [number, number, number] = [0, 0, 1];   // axial plane normal (S)

Deno.test("length and midpoint are the obvious things", () => {
  assertEquals(lineLengthMm([0, 0, 0], [3, 4, 0]), 5);
  assertEquals(midpoint([0, 0, 0], [4, 6, 8]), [2, 3, 4]);
  assertEquals(lineLengthMm([1, 2, 3], [1, 2, 3]), 0);
});

Deno.test("the perpendicular stays IN the plane and is perpendicular", () => {
  const p = perpendicularInPlane([0, 0, 5], [10, 0, 5], AX);
  assertAlmostEquals(Math.abs(p[1]), 1, 1e-9);     // along y
  assertAlmostEquals(p[2], 0, 1e-9);               // no out-of-plane component
  assertAlmostEquals(angleBetweenDeg([10, 0, 0], p), 90, 1e-9);
});

Deno.test("a long axis along the view normal has no in-plane perpendicular", () => {
  // Invisible in this plane; returning a zero vector is how the caller learns that.
  assertEquals(perpendicularInPlane([0, 0, 0], [0, 0, 10], AX), [0, 0, 0]);
});

Deno.test("the suggested short axis is perpendicular, centred, and half the long axis", () => {
  const a: [number, number, number] = [0, 0, 5], b: [number, number, number] = [20, 0, 5];
  const [s0, s1] = suggestShortAxis(a, b, AX);
  assertAlmostEquals(lineLengthMm(s0, s1), 10, 1e-9);
  assertEquals(midpoint(s0, s1), [10, 0, 5]);
  assertAlmostEquals(angleBetweenDeg([20, 0, 0], [s1[0] - s0[0], s1[1] - s0[1], s1[2] - s0[2]]), 90, 1e-9);
});

Deno.test("dragging the short axis keeps it perpendicular and centred", () => {
  const a: [number, number, number] = [0, 0, 5], b: [number, number, number] = [20, 0, 5];
  // A drag that is off-axis in both x and y: only the perpendicular component may survive.
  const [s0, s1] = snapToPerpendicular(a, b, AX, [17, 6, 5]);
  assertAlmostEquals(lineLengthMm(s0, s1), 12, 1e-9);     // 2 * |6|
  assertEquals(midpoint(s0, s1), [10, 0, 5]);
  assertAlmostEquals(angleBetweenDeg([20, 0, 0], [s1[0] - s0[0], s1[1] - s0[1], s1[2] - s0[2]]), 90, 1e-9);
});

Deno.test("RECIST reports the SHORT axis for a node and the LONG axis for a lesion", () => {
  const m = bidimensional([0, 0, 0], [25, 0, 0], [12.5, -9, 0], [12.5, 9, 0], "node");
  assertAlmostEquals(m.longMm, 25, 1e-9);
  assertAlmostEquals(m.shortMm, 18, 1e-9);
  assertEquals(m.recistAxis, "short");
  assertAlmostEquals(m.recistMm, 18, 1e-9);
  assertAlmostEquals(m.productCm2, 2.5 * 1.8, 1e-9);
  assertAlmostEquals(m.angleDeg, 90, 1e-9);

  const l = bidimensional([0, 0, 0], [25, 0, 0], [12.5, -9, 0], [12.5, 9, 0], "lesion");
  assertEquals(l.recistAxis, "long");
  assertAlmostEquals(l.recistMm, 25, 1e-9);
});

Deno.test("a cross pulled off perpendicular reports its angle rather than hiding it", () => {
  const m = bidimensional([0, 0, 0], [20, 0, 0], [10, 0, 0], [10 + 10, 10, 0]);
  // 45 degrees off: the number is still reported, but so is the fact that it is not RECIST.
  assertAlmostEquals(m.angleDeg, 45, 1e-6);
});
