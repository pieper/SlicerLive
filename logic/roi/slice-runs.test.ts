import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { axisForRas, ijkToRas, rasToIjkPoint, sliceRuns } from "./slice-runs.ts";

// A standard axial series: i -> -x (Left), j -> -y (Posterior), k -> +z, 2 mm isotropic.
const M = [
  -2, 0, 0, 100,
  0, -2, 0, 100,
  0, 0, 2, -50,
  0, 0, 0, 1,
];
const dims: [number, number, number] = [10, 10, 10];

function maskWith(set: [number, number, number][]) {
  const m = new Uint8Array(1000);
  for (const [i, j, k] of set) m[(k * 10 + j) * 10 + i] = 1;
  return { mask: m, dims, ijkToRAS: M };
}

Deno.test("ijkToRas and rasToIjkPoint round-trip", () => {
  const r = ijkToRas(M, 3, 4, 5);
  assertEquals(r, [100 - 6, 100 - 8, -50 + 10]);
  const back = rasToIjkPoint(M, r)!;
  assertAlmostEquals(back[0], 3, 1e-9);
  assertAlmostEquals(back[1], 4, 1e-9);
  assertAlmostEquals(back[2], 5, 1e-9);
});

Deno.test("axisForRas finds the index axis and its sign", () => {
  assertEquals(axisForRas(M, 0), { axis: 0, step: -1 });   // x runs backwards along i
  assertEquals(axisForRas(M, 1), { axis: 1, step: -1 });
  assertEquals(axisForRas(M, 2), { axis: 2, step: 1 });
});

Deno.test("one run per contiguous span, with the right endpoints", () => {
  const g = maskWith([[2, 5, 4], [3, 5, 4], [4, 5, 4], [7, 5, 4]]);
  const focus = ijkToRas(M, 0, 0, 4);                       // the k = 4 slice
  const runs = sliceRuns(g, focus, 2);                      // axial: normal is RAS z
  assertEquals(runs.length, 2);
  // The 3-voxel run spans i = 2..4, the single voxel is its own run.
  const spans = runs.map(([a, b]) => Math.abs(a[0] - b[0])).sort((x, y) => x - y);
  assertAlmostEquals(spans[0], 0, 1e-9);                    // one voxel: start == end
  assertAlmostEquals(spans[1], 4, 1e-9);                    // 2 voxels of 2 mm between centres
});

Deno.test("a slice with nothing on it yields no runs", () => {
  const g = maskWith([[2, 5, 4]]);
  assertEquals(sliceRuns(g, ijkToRas(M, 0, 0, 7), 2).length, 0);
});

Deno.test("a focus outside the volume yields no runs rather than throwing", () => {
  const g = maskWith([[2, 5, 4]]);
  assertEquals(sliceRuns(g, [1e4, 1e4, 1e4], 2).length, 0);
});

Deno.test("the same voxels are found from every plane", () => {
  // A 2x2x2 block: each of the three planes through its centre must see 2 runs of 2 voxels.
  const g = maskWith([
    [4, 4, 4], [5, 4, 4], [4, 5, 4], [5, 5, 4],
    [4, 4, 5], [5, 4, 5], [4, 5, 5], [5, 5, 5],
  ]);
  for (const axis of [0, 1, 2] as const) {
    const runs = sliceRuns(g, ijkToRas(M, 4, 4, 4), axis);
    assertEquals(runs.length, 2, `axis ${axis}`);
    for (const [a, b] of runs) {
      // Each run spans exactly one voxel step of 2 mm.
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      assertAlmostEquals(d, 2, 1e-9, `axis ${axis}`);
    }
  }
});

Deno.test("runs lie IN the requested slice plane", () => {
  const g = maskWith([[2, 5, 4], [3, 5, 4]]);
  const focus = ijkToRas(M, 0, 0, 4);
  for (const [a, b] of sliceRuns(g, focus, 2)) {
    assertAlmostEquals(a[2], focus[2], 1e-9);
    assertAlmostEquals(b[2], focus[2], 1e-9);
  }
});
