import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import {
  boxIndices,
  clampBox,
  ellipsoidIndices,
  percentileSorted,
  regionStats,
  statsOver,
} from "./region-stats.ts";

const dims: [number, number, number] = [10, 10, 10];
const spacing: [number, number, number] = [2, 2, 2];           // 8 mm^3 per voxel
const ramp = new Float32Array(1000);
for (let i = 0; i < 1000; i++) ramp[i] = i;

Deno.test("percentileSorted interpolates between order statistics", () => {
  const s = [0, 10, 20, 30, 40];
  assertEquals(percentileSorted(s, 0), 0);
  assertEquals(percentileSorted(s, 1), 40);
  assertEquals(percentileSorted(s, 0.5), 20);
  assertEquals(percentileSorted(s, 0.25), 10);
  assertAlmostEquals(percentileSorted(s, 0.3), 12, 1e-9);
  assertEquals(Number.isNaN(percentileSorted([], 0.5)), true);
  assertEquals(percentileSorted([7], 0.9), 7);
});

Deno.test("a 1-voxel box has that voxel's value and zero spread", () => {
  const s = regionStats("box", ramp, dims, spacing, [3, 4, 5], [3, 4, 5]);
  assertEquals(s.count, 1);
  assertEquals(s.mean, 3 + 4 * 10 + 5 * 100);
  assertEquals(s.sd, 0);
  assertEquals(s.min, s.max);
  assertAlmostEquals(s.volumeMl, 8 / 1000, 1e-12);
});

Deno.test("box counts every voxel and the volume follows the spacing", () => {
  const s = regionStats("box", ramp, dims, spacing, [0, 0, 0], [1, 2, 3]);
  assertEquals(s.count, 2 * 3 * 4);
  assertAlmostEquals(s.volumeMl, (24 * 8) / 1000, 1e-12);
});

Deno.test("the box is clamped to the volume, not wrapped", () => {
  const b = clampBox(dims, [-5, -5, -5], [2, 2, 2]);
  assertEquals(b, { lo: [0, 0, 0], hi: [2, 2, 2] });
  assertEquals(clampBox(dims, [-9, 0, 0], [-7, 2, 2]), null);
  assertEquals(clampBox(dims, [20, 0, 0], [30, 2, 2]), null);
  // Every produced index must be in range.
  const idx = [...boxIndices(dims, [-3, -3, -3], [12, 12, 12])];
  assertEquals(idx.length, 1000);
  assertEquals(idx.every((i) => i >= 0 && i < 1000), true);
});

Deno.test("the ellipsoid is inscribed in the box and is strictly smaller", () => {
  const a: [number, number, number] = [2, 2, 2], b: [number, number, number] = [8, 8, 8];
  const box = [...boxIndices(dims, a, b)].length;
  const ell = [...ellipsoidIndices(dims, a, b)].length;
  assertEquals(box, 7 * 7 * 7);
  // A sphere inscribed in a cube is pi/6 = 52.4% of it. On a 7-voxel span the discrete count
  // should land close to that; a radius taken as half the CENTRE distance instead of half the
  // footprint gives 36%, which is how the off-by-half-a-voxel was caught.
  assertEquals(ell < box, true);
  assertAlmostEquals(ell / box, Math.PI / 6, 0.06);
  // Its corners are excluded, its centre included.
  const corner = (8 * 10 + 8) * 10 + 8;
  const centre = (5 * 10 + 5) * 10 + 5;
  const set = new Set(ellipsoidIndices(dims, a, b));
  assertEquals(set.has(corner), false);
  assertEquals(set.has(centre), true);
});

Deno.test("mean, SD and percentiles on a known set", () => {
  const data = new Float32Array([2, 4, 4, 4, 5, 5, 7, 9]);
  const s = statsOver(data, data.keys(), 1000, 1);        // 1000 mm^3 -> 1 mL per voxel
  assertEquals(s.count, 8);
  assertEquals(s.mean, 5);
  assertAlmostEquals(s.sdPopulation, 2, 1e-9);            // the textbook example
  assertAlmostEquals(s.sd, Math.sqrt(32 / 7), 1e-9);      // divisor n-1
  assertEquals(s.min, 2);
  assertEquals(s.max, 9);
  assertEquals(s.median, 4.5);
  assertEquals(s.sum, 40);
  assertEquals(s.volumeMl, 8);
});

Deno.test("scale is applied to values, and scales the right statistics", () => {
  const data = new Float32Array([1, 2, 3, 4]);
  const raw = statsOver(data, data.keys(), 1000, 1);
  const scaled = statsOver(data, data.keys(), 1000, 2.5);
  assertAlmostEquals(scaled.mean, raw.mean * 2.5, 1e-9);
  assertAlmostEquals(scaled.sd, raw.sd * 2.5, 1e-9);
  assertAlmostEquals(scaled.max, raw.max * 2.5, 1e-9);
  // Volume is geometry and must NOT scale with the value scale.
  assertEquals(scaled.volumeMl, raw.volumeMl);
  assertEquals(scaled.count, raw.count);
});

Deno.test("an empty region reports count 0 rather than throwing or returning 0 mean", () => {
  const s = regionStats("box", ramp, dims, spacing, [50, 50, 50], [60, 60, 60]);
  assertEquals(s.count, 0);
  assertEquals(Number.isNaN(s.mean), true);
  assertEquals(s.volumeMl, 0);
});

Deno.test("a flat region has zero SD and equal percentiles", () => {
  const flat = new Float32Array(1000).fill(42);
  const s = regionStats("box", flat, dims, spacing, [1, 1, 1], [5, 5, 5]);
  assertEquals(s.sd, 0);
  assertEquals(s.p5, 42);
  assertEquals(s.p95, 42);
  assertEquals(s.median, 42);
});
