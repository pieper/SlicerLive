// T1: rigid fitting. A known transform applied to synthetic points must be recovered exactly, and
// the degenerate cases must refuse rather than return a confident wrong answer.
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import {
  applyRigidToPoint,
  composeRowMajor,
  invertRigid,
  labelCentroids,
  pairCentroids,
  type PointPair,
  registeredIjkToRAS,
  rigidFit,
} from "./procrustes.ts";
import type { Vec3 } from "../../render/mat4.ts";

/** Row-major rigid matrix from axis-angle + translation. */
function rigid(axis: Vec3, deg: number, t: Vec3): number[] {
  const n = Math.hypot(...axis);
  const [x, y, z] = axis.map((v) => v / n);
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), C = 1 - c;
  return [
    x * x * C + c, x * y * C - z * s, x * z * C + y * s, t[0],
    y * x * C + z * s, y * y * C + c, y * z * C - x * s, t[1],
    z * x * C - y * s, z * y * C + x * s, z * z * C + c, t[2],
    0, 0, 0, 1,
  ];
}

const CLOUD: Vec3[] = [
  [0, 0, 0], [100, 5, -3], [-20, 80, 10], [15, -30, 120],
  [60, 60, 60], [-45, 20, -70], [30, -80, 25], [5, 40, -50],
];

Deno.test("a known rotation and translation is recovered exactly", () => {
  const M = rigid([0.3, 1, 0.2], 17, [12, -4, 30]);
  const pairs: PointPair[] = CLOUD.map((a) => ({ a, b: applyRigidToPoint(M, a) }));
  const fit = rigidFit(pairs)!;
  assert(fit);
  assertAlmostEquals(fit.rmsMm, 0, 1e-9);
  for (let i = 0; i < 16; i++) assertAlmostEquals(fit.matrix[i], M[i], 1e-9, `element ${i}`);
  assertAlmostEquals(fit.rotationDeg, 17, 1e-6);
});

Deno.test("a pure translation gives zero rotation", () => {
  const M = rigid([0, 0, 1], 0, [10, -20, 5]);
  const fit = rigidFit(CLOUD.map((a) => ({ a, b: applyRigidToPoint(M, a) })))!;
  assertAlmostEquals(fit.rotationDeg, 0, 1e-6);
  assertAlmostEquals(fit.translationMm[0], 10, 1e-9);
  assertAlmostEquals(fit.translationMm[1], -20, 1e-9);
  assertAlmostEquals(fit.translationMm[2], 5, 1e-9);
});

Deno.test("a 180 degree rotation is handled, where a naive SVD would flip", () => {
  const M = rigid([0, 0, 1], 180, [0, 0, 0]);
  const fit = rigidFit(CLOUD.map((a) => ({ a, b: applyRigidToPoint(M, a) })))!;
  assertAlmostEquals(fit.rmsMm, 0, 1e-8);
  assertAlmostEquals(fit.rotationDeg, 180, 1e-4);
});

Deno.test("the fit is proper rotation only -- it will not mirror to reduce error", () => {
  // A reflected target cannot be reached by any rotation, so the residual must stay large.
  const pairs: PointPair[] = CLOUD.map((a) => ({ a, b: [-a[0], a[1], a[2]] as Vec3 }));
  const fit = rigidFit(pairs)!;
  assert(fit.rmsMm > 10, `a reflection was fitted as if it were a rotation (rms ${fit.rmsMm})`);
  // And the matrix must still be a proper rotation: determinant +1.
  const m = fit.matrix;
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8]);
  assertAlmostEquals(det, 1, 1e-9);
});

Deno.test("noise degrades the fit gracefully and is reported", () => {
  const M = rigid([1, 0.2, 0.1], 9, [5, 5, -5]);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * 6;
  const pairs: PointPair[] = CLOUD.map((a, i) => {
    const b = applyRigidToPoint(M, a);
    return { a, b: [b[0] + rnd(), b[1] + rnd(), b[2] + rnd()] as Vec3, label: `p${i}` };
  });
  const fit = rigidFit(pairs)!;
  assert(fit.rmsMm > 0 && fit.rmsMm < 4, `rms ${fit.rmsMm}`);
  assertAlmostEquals(fit.rotationDeg, 9, 1.5);
  // Residuals come back worst-first, which is how a bad organ gets noticed.
  assertEquals(fit.residuals.length, CLOUD.length);
  assert(fit.residuals[0].mm >= fit.residuals[fit.residuals.length - 1].mm);
});

Deno.test("one wildly wrong correspondence shows up as the worst residual", () => {
  const M = rigid([0, 1, 0], 5, [2, 0, 1]);
  const pairs: PointPair[] = CLOUD.map((a, i) => ({ a, b: applyRigidToPoint(M, a), label: `p${i}` }));
  pairs[3] = { ...pairs[3], b: [500, 500, 500], label: "broken" };
  const fit = rigidFit(pairs)!;
  assertEquals(fit.residuals[0].label, "broken");
});

Deno.test("weights decide which correspondences the fit listens to", () => {
  const M = rigid([0, 0, 1], 12, [3, 3, 0]);
  const pairs: PointPair[] = CLOUD.map((a, i) => ({ a, b: applyRigidToPoint(M, a), w: 100, label: `p${i}` }));
  pairs.push({ a: [0, 0, 0], b: [400, 0, 0], w: 1e-6, label: "ignored" });
  const fit = rigidFit(pairs)!;
  // The near-zero weight must not drag the fit off the exact answer.
  assertAlmostEquals(fit.rotationDeg, 12, 0.05);
});

Deno.test("fewer than three pairs, or collinear points, refuse to fit", () => {
  const M = rigid([0, 0, 1], 10, [1, 2, 3]);
  assertEquals(rigidFit([]), null);
  assertEquals(rigidFit([{ a: [0, 0, 0], b: [1, 1, 1] }]), null);
  assertEquals(rigidFit(CLOUD.slice(0, 2).map((a) => ({ a, b: applyRigidToPoint(M, a) }))), null);
  // Collinear: the rotation about that line is undetermined, so a confident answer would be a lie.
  const line: Vec3[] = [[0, 0, 0], [10, 0, 0], [20, 0, 0], [30, 0, 0]];
  assertEquals(rigidFit(line.map((a) => ({ a, b: applyRigidToPoint(M, a) }))), null);
  // Coincident points are the other degenerate case.
  assertEquals(rigidFit([0, 1, 2].map(() => ({ a: [5, 5, 5] as Vec3, b: [6, 6, 6] as Vec3 }))), null);
});

Deno.test("inverting a rigid transform round-trips", () => {
  const M = rigid([0.4, -0.2, 1], 33, [7, -11, 2]);
  const I = invertRigid(M);
  for (const p of CLOUD) {
    const back = applyRigidToPoint(I, applyRigidToPoint(M, p));
    for (let i = 0; i < 3; i++) assertAlmostEquals(back[i], p[i], 1e-9);
  }
});

Deno.test("registering a volume composes with its ijkToRAS instead of resampling", () => {
  // A 2 mm isotropic volume at an offset, row-major ijkToRAS.
  const ijkToRAS = [2, 0, 0, -100, 0, 2, 0, -50, 0, 0, 2, -200, 0, 0, 0, 1];
  const M = rigid([0, 0, 1], 90, [10, 0, 0]);
  const reg = registeredIjkToRAS(ijkToRAS, { matrix: M } as never);
  // Voxel (1,0,0) sits at RAS (-98,-50,-200); after a 90 deg turn about S plus 10 mm in R it must
  // land where applying the transform to that point lands.
  const direct = applyRigidToPoint(M, applyRigidToPoint(ijkToRAS, [1, 0, 0]));
  const viaReg = applyRigidToPoint(reg, [1, 0, 0]);
  for (let i = 0; i < 3; i++) assertAlmostEquals(viaReg[i], direct[i], 1e-9);
});

Deno.test("composeRowMajor applies the right operand first", () => {
  const A = rigid([0, 0, 1], 90, [0, 0, 0]);
  const B = rigid([0, 0, 1], 0, [10, 0, 0]);
  // (A . B) must translate THEN rotate.
  const p: Vec3 = [0, 0, 0];
  const got = applyRigidToPoint(composeRowMajor(A, B), p);
  const want = applyRigidToPoint(A, applyRigidToPoint(B, p));
  for (let i = 0; i < 3; i++) assertAlmostEquals(got[i], want[i], 1e-9);
});

Deno.test("centroids come back in RAS, and tiny labels are dropped", () => {
  const dims: [number, number, number] = [10, 10, 10];
  const lab = new Float32Array(1000);
  // Label 1: a 4x4x4 block at the origin corner. Label 2: three stray voxels.
  for (let k = 0; k < 4; k++) for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) lab[(k * 10 + j) * 10 + i] = 1;
  lab[999] = 2; lab[998] = 2; lab[997] = 2;
  const ijkToRAS = [2, 0, 0, -10, 0, 2, 0, -20, 0, 0, 2, -30, 0, 0, 0, 1];
  const c = labelCentroids(lab, dims, ijkToRAS, 50);
  assertEquals([...c.keys()], [1]);                       // label 2 is below minVoxels
  assertEquals(c.get(1)!.voxels, 64);
  // index centroid is (1.5,1.5,1.5) -> RAS (-7,-17,-27)
  assertAlmostEquals(c.get(1)!.center[0], -7, 1e-9);
  assertAlmostEquals(c.get(1)!.center[1], -17, 1e-9);
  assertAlmostEquals(c.get(1)!.center[2], -27, 1e-9);
});

Deno.test("pairing keeps only labels in both, weights by the WEAKER evidence, and honours a filter", () => {
  const mk = (e: [number, Vec3, number][]) =>
    new Map(e.map(([l, center, voxels]) => [l, { label: l, center, voxels }]));
  const moving = mk([[1, [0, 0, 0], 1000], [2, [10, 0, 0], 40], [3, [0, 10, 0], 500]]);
  const fixed = mk([[1, [1, 0, 0], 900], [2, [11, 0, 0], 4000], [9, [0, 0, 9], 100]]);
  const pairs = pairCentroids(moving, fixed, undefined, { 1: "liver", 2: "spleen" });
  assertEquals(pairs.map((p) => p.label), ["liver", "spleen"]);   // 3 and 9 are not in both
  assertEquals(pairs[0].w, 900);                                   // min(1000, 900)
  assertEquals(pairs[1].w, 40);                                    // min(40, 4000)
  // A filter is how the limbs get excluded.
  assertEquals(pairCentroids(moving, fixed, (l) => l !== 2).map((p) => p.label), ["1"]);
});

// ── locally-weighted fitting ───────────────────────────────────────────────────────────────────

import { DEFAULT_LOCAL_SIGMA_MM, localRigidFit } from "./procrustes.ts";

/** Two halves of a body that moved DIFFERENTLY: the upper half shifted +30 mm in S, the lower
 *  half rotated 20 degrees about S. No single rigid transform fits both, which is the whole
 *  reason a local fit exists. */
function twoRegimes(): PointPair[] {
  const upper = rigid([0, 0, 1], 0, [0, 0, 30]);
  const lower = rigid([0, 0, 1], 20, [0, 0, 0]);
  const pts: { p: Vec3; label: string }[] = [
    { p: [40, 10, 300], label: "lung_right" }, { p: [-40, 10, 300], label: "lung_left" },
    { p: [20, -20, 280], label: "heart" }, { p: [0, 30, 320], label: "trachea" },
    { p: [50, 0, -300], label: "femur_right" }, { p: [-50, 0, -300], label: "femur_left" },
    { p: [20, -30, -280], label: "bladder" }, { p: [0, 40, -320], label: "sacrum" },
  ];
  return pts.map(({ p, label }) => ({
    a: p, b: applyRigidToPoint(p[2] > 0 ? upper : lower, p), label, w: 1000,
  }));
}

Deno.test("a local fit near one regime matches that regime, not the compromise", () => {
  const pairs = twoRegimes();
  const global = rigidFit(pairs)!;
  // The global fit splits the difference and fits neither well.
  assert(global.rmsMm > 15, `global rms ${global.rmsMm}`);

  // Up in the chest, the answer is the pure +30 mm shift.
  const up = localRigidFit(pairs, [0, 0, 300], { sigma: 90 })!;
  assert(up, "no local fit in the chest");
  assertAlmostEquals(up.rotationDeg, 0, 2);
  assertAlmostEquals(up.translationMm[2], 30, 3);
  assert(up.rmsMm < global.rmsMm, `local ${up.rmsMm} should beat global ${global.rmsMm}`);

  // Down in the pelvis, it is the 20 degree rotation.
  const down = localRigidFit(pairs, [0, 0, -300], { sigma: 90 })!;
  assertAlmostEquals(down.rotationDeg, 20, 2);
  assert(down.rmsMm < global.rmsMm);
});

Deno.test("the nearest segment dominates, and is reported", () => {
  const pairs = twoRegimes();
  assertEquals(localRigidFit(pairs, [45, 5, 300], { sigma: 80 })!.dominant, "lung_right");
  assertEquals(localRigidFit(pairs, [-55, 0, -300], { sigma: 80 })!.dominant, "femur_left");
});

Deno.test("effective sample size says how local the fit really is", () => {
  const pairs = twoRegimes();
  const tight = localRigidFit(pairs, [0, 0, 300], { sigma: 60 })!;
  const wide = localRigidFit(pairs, [0, 0, 300], { sigma: 100000 })!;
  assert(tight.effective < wide.effective, `${tight.effective} vs ${wide.effective}`);
  // With a huge sigma every pair counts equally, so it degenerates to the global fit.
  assertAlmostEquals(wide.effective, pairs.length, 0.1);
  assertAlmostEquals(wide.rotationDeg, rigidFit(pairs)!.rotationDeg, 0.5);
});

Deno.test("a sigma too small to determine a rotation widens rather than returning nonsense", () => {
  const pairs = twoRegimes();
  // 1 mm would leave essentially one correspondence; it must widen until the fit is determined.
  const f = localRigidFit(pairs, [40, 10, 300], { sigma: 1 })!;
  assert(f, "gave up instead of widening");
  assert(f.sigmaMm > 1, `sigma did not widen (${f.sigmaMm})`);
  assert(f.effective >= 3, `effective ${f.effective}`);
});

Deno.test("too few correspondences to ever determine a rotation returns null, not a guess", () => {
  const two: PointPair[] = [
    { a: [0, 0, 0], b: [1, 0, 0], label: "a" },
    { a: [10, 0, 0], b: [11, 0, 0], label: "b" },
  ];
  assertEquals(localRigidFit(two, [0, 0, 0]), null);
});

Deno.test("a local fit varies CONTINUOUSLY along a drag, with no jumps between segments", () => {
  // The reason weights fall off smoothly rather than picking a winner: a reader dragging across
  // the body must not see the alignment snap each time a different organ becomes nearest.
  //
  // Continuity is tested by HALVING the step, not against a fixed threshold. These two regimes
  // genuinely differ by 20 degrees and 30 mm, so the transform must change a lot somewhere; what
  // makes it continuous rather than a jump is that finer steps produce proportionally smaller
  // changes. A discontinuity would keep the same worst step no matter how finely it was sampled.
  const pairs = twoRegimes();
  const sweep = (step: number) => {
    let prev = localRigidFit(pairs, [0, 0, 400], { sigma: DEFAULT_LOCAL_SIGMA_MM })!;
    let worst = 0;
    for (let z = 400 - step; z >= -400; z -= step) {
      const f = localRigidFit(pairs, [0, 0, z], { sigma: DEFAULT_LOCAL_SIGMA_MM })!;
      worst = Math.max(worst, Math.abs(f.rotationDeg - prev.rotationDeg)
        + Math.hypot(...f.translationMm.map((v, i) => v - prev.translationMm[i])));
      prev = f;
    }
    return worst;
  };
  const coarse = sweep(20), fine = sweep(5);
  assert(fine < coarse * 0.45, `halving the step did not shrink the change: ${coarse.toFixed(1)} -> ${fine.toFixed(1)}`);
  assert(fine < 4, `even a 5 mm step moved the transform by ${fine.toFixed(1)} (deg+mm)`);
});
