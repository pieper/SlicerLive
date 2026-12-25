// T1: distance-map registration. The test that matters is recovery — transform a shape by a known
// rigid motion, then check the registration finds it back — because that is the only thing the
// method is for.
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { cropMask, registerByDistanceMap, signedDistanceMap, unionBox } from "./distance-map.ts";
import { applyRigidToPoint } from "./procrustes.ts";
import type { Vec3 } from "../../render/mat4.ts";

const DIMS: [number, number, number] = [48, 48, 48];
const SP: Vec3 = [2, 2, 2];

/** An L-shaped solid, so orientation is actually determined (a sphere would not pin rotation). */
function shape(shift: Vec3 = [0, 0, 0], rotDeg = 0): Uint8Array {
  const [nx, ny, nz] = DIMS;
  const m = new Uint8Array(nx * ny * nz);
  const c = [24, 24, 24];
  const a = (rotDeg * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        // Undo the motion, then test membership of the canonical L.
        let x = i - c[0] - shift[0] / SP[0], y = j - c[1] - shift[1] / SP[1];
        const z = k - c[2] - shift[2] / SP[2];
        const rx = cs * x + sn * y, ry = -sn * x + cs * y;
        x = rx; y = ry;
        const inLong = x >= -9 && x <= 9 && y >= -3 && y <= 3 && z >= -3 && z <= 3;
        const inFoot = x >= 4 && x <= 9 && y >= 3 && y <= 11 && z >= -3 && z <= 3;
        if (inLong || inFoot) m[(k * ny + j) * nx + i] = 1;
      }
    }
  }
  return m;
}

Deno.test("the signed distance map is negative inside, positive outside, and exact", () => {
  const [nx, ny, nz] = [9, 9, 9] as [number, number, number];
  const m = new Uint8Array(nx * ny * nz);
  const at = (i: number, j: number, k: number) => (k * ny + j) * nx + i;
  m[at(4, 4, 4)] = 1;                                   // a single voxel at the centre
  const d = signedDistanceMap(m, [nx, ny, nz], [1, 2, 4]);
  // Distance is to the nearest voxel CENTRE of the other phase, not to the object boundary as
  // ITK's SignedMaurer measures it -- about half a voxel apart. The lone voxel is therefore 1 mm
  // "inside" (its nearest background centre is one voxel away in x), not 0.
  assertAlmostEquals(d[at(4, 4, 4)], -1, 1e-6);
  assertAlmostEquals(d[at(5, 4, 4)], 1, 1e-6);          // one voxel in x = 1 mm
  assertAlmostEquals(d[at(4, 6, 4)], 4, 1e-6);          // two voxels in y = 4 mm
  assertAlmostEquals(d[at(4, 4, 6)], 8, 1e-6);          // two voxels in z = 8 mm
  assertAlmostEquals(d[at(6, 6, 4)], Math.hypot(2, 4), 1e-6);   // exact, not a chamfer
  // Inside is negative: a solid block's centre is a voxel from the outside.
  const b = new Uint8Array(nx * ny * nz);
  for (let k = 3; k <= 5; k++) for (let j = 3; j <= 5; j++) for (let i = 3; i <= 5; i++) b[at(i, j, k)] = 1;
  assert(signedDistanceMap(b, [nx, ny, nz], [1, 1, 1])[at(4, 4, 4)] < 0);
});

Deno.test("the union box covers both masks and is padded", () => {
  const a = shape([0, 0, 0]);
  const b = shape([20, 0, 0]);
  const box = unionBox(a, b, DIMS, [4, 4, 4])!;
  assert(box.lo[0] >= 0 && box.hi[0] <= DIMS[0] - 1);
  const ca = cropMask(a, DIMS, box), cb = cropMask(b, DIMS, box);
  // Nothing is lost by the crop.
  const count = (m: ArrayLike<number>) => { let n = 0; for (let i = 0; i < m.length; i++) if (m[i]) n++; return n; };
  assertEquals(count(ca.data), count(a));
  assertEquals(count(cb.data), count(b));
  assertEquals(unionBox(new Uint8Array(8), new Uint8Array(8), [2, 2, 2]), null);
});

Deno.test("a pure translation is recovered", () => {
  const fixed = shape([8, -6, 4]);
  const moving = shape([0, 0, 0]);
  const fit = registerByDistanceMap(fixed, moving, DIMS, SP)!;
  assert(fit, "no fit");
  assertAlmostEquals(fit.translationMm[0], 8, 1.2);
  assertAlmostEquals(fit.translationMm[1], -6, 1.2);
  assertAlmostEquals(fit.translationMm[2], 4, 1.2);
  assert(fit.mse < fit.mseInitial, `${fit.mse} should beat ${fit.mseInitial}`);
  assert(fit.rmsMm < 1.5, `surfaces still ${fit.rmsMm.toFixed(2)} mm apart`);
});

Deno.test("a rotation is recovered, which a centroid match cannot do at all", () => {
  const fixed = shape([0, 0, 0], 20);
  const moving = shape([0, 0, 0], 0);
  const fit = registerByDistanceMap(fixed, moving, DIMS, SP)!;
  assertAlmostEquals(fit.rotationDeg, 20, 4);
  assert(fit.mse < fit.mseInitial * 0.3, `${fit.mse} vs ${fit.mseInitial}`);
  // A centroid match would report zero rotation here: the two shapes share a centroid.
  assert(fit.rotationDeg > 10, "no rotation was found");
});

Deno.test("a combined rotation and translation is recovered, and the matrix maps points", () => {
  const fixed = shape([6, 4, -4], 15);
  const moving = shape([0, 0, 0], 0);
  const fit = registerByDistanceMap(fixed, moving, DIMS, SP)!;
  assert(fit.rmsMm < 2, `surfaces ${fit.rmsMm.toFixed(2)} mm apart`);
  // The matrix must be a proper rotation.
  const m = fit.matrix;
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8]);
  assertAlmostEquals(det, 1, 1e-6);
  // And it must actually move the moving centroid toward the fixed one.
  const centroid = (mask: Uint8Array): Vec3 => {
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (let k = 0, idx = 0; k < DIMS[2]; k++) {
      for (let j = 0; j < DIMS[1]; j++) {
        for (let i = 0; i < DIMS[0]; i++, idx++) if (mask[idx]) { sx += i; sy += j; sz += k; n++; }
      }
    }
    return [sx / n * SP[0], sy / n * SP[1], sz / n * SP[2]];
  };
  const cf = centroid(fixed), cm = centroid(moving);
  const moved = applyRigidToPoint(fit.matrix, cm);
  const before = Math.hypot(cm[0] - cf[0], cm[1] - cf[1], cm[2] - cf[2]);
  const after = Math.hypot(moved[0] - cf[0], moved[1] - cf[1], moved[2] - cf[2]);
  assert(after < before * 0.25, `centroid offset ${before.toFixed(1)} -> ${after.toFixed(1)} mm`);
});

Deno.test("an already-aligned pair is left alone", () => {
  const s = shape([0, 0, 0]);
  const fit = registerByDistanceMap(s, s, DIMS, SP)!;
  assert(fit.rotationDeg < 2, `${fit.rotationDeg} deg of spurious rotation`);
  assert(Math.hypot(...fit.translationMm) < 1.5, `${Math.hypot(...fit.translationMm)} mm of spurious shift`);
});

Deno.test("an empty mask yields no fit rather than a wrong one", () => {
  assertEquals(registerByDistanceMap(new Uint8Array(48 * 48 * 48), new Uint8Array(48 * 48 * 48), DIMS, SP), null);
});

Deno.test("the origin is honoured, so world coordinates come back in world coordinates", () => {
  const fixed = shape([8, 0, 0]);
  const moving = shape([0, 0, 0]);
  const o: Vec3 = [-300, 125, -1000];
  const a = registerByDistanceMap(fixed, moving, DIMS, SP, [0, 0, 0])!;
  const b = registerByDistanceMap(fixed, moving, DIMS, SP, o)!;
  // A shifted origin must not change the MOTION, only where it is expressed.
  assertAlmostEquals(b.translationMm[0], a.translationMm[0], 0.4);
  assertAlmostEquals(b.rotationDeg, a.rotationDeg, 1.5);
});

// ── registering across two grids that only partly overlap ──────────────────────────────────────

import { onCommonGrid, registerGriddedMasks } from "./distance-map.ts";

Deno.test("a common grid keeps everything both masks hold", () => {
  // Two grids offset in z, overlapping only in part — which is the normal case for two whole-body
  // scans that started at different table positions.
  const a = { mask: new Uint8Array(4 * 4 * 4), dims: [4, 4, 4] as [number, number, number], origin: [0, 0, 0] as Vec3, spacing: [2, 2, 2] as Vec3 };
  const b = { mask: new Uint8Array(4 * 4 * 4), dims: [4, 4, 4] as [number, number, number], origin: [0, 0, -6] as Vec3, spacing: [2, 2, 2] as Vec3 };
  a.mask[0] = 1;                       // a's first voxel, at z = 0
  b.mask[0] = 1;                       // b's first voxel, at z = -6, OUTSIDE a's grid
  const c = onCommonGrid(a, b)!;
  assert(c, "no common grid");
  const count = (m: Uint8Array) => { let n = 0; for (const v of m) if (v) n++; return n; };
  assertEquals(count(c.a), 1, "a's voxel was lost");
  assertEquals(count(c.b), 1, "b's voxel was lost — this is the clipping the helper exists to stop");
  assertEquals(c.origin[2], -6);
  assertEquals(c.dims[2], 7);          // -6 .. 6 at 2 mm
  // Different spacings cannot share a grid without interpolating, so it refuses.
  assertEquals(onCommonGrid(a, { ...b, spacing: [2, 2, 3] as Vec3 }), null);
});

Deno.test("a structure outside the other study's extent still registers", () => {
  // The exact failure seen on the real data: the moving structure sits below the fixed grid, so
  // resampling onto the fixed grid lost a slice of it and the fit was 10 mm out.
  const dims: [number, number, number] = [40, 40, 40];
  const sp: Vec3 = [2, 2, 2];
  const blob = (ox: number, oy: number, oz: number) => {
    const m = new Uint8Array(40 * 40 * 40);
    for (let k = 0; k < 40; k++) {
      for (let j = 0; j < 40; j++) {
        for (let i = 0; i < 40; i++) {
          const x = i - 20 - ox, y = j - 20 - oy, z = k - 20 - oz;
          if (x * x / 64 + y * y / 25 + z * z / 16 <= 1) m[(k * 40 + j) * 40 + i] = 1;
        }
      }
    }
    return m;
  };
  // The moving grid starts 60 mm lower, and its blob sits near its own bottom.
  const fixed = { mask: blob(0, 0, 0), dims, origin: [0, 0, 0] as Vec3, spacing: sp };
  const moving = { mask: blob(2, -1, 0), dims, origin: [0, 0, -60] as Vec3, spacing: sp };
  const fit = registerGriddedMasks(fixed, moving, { pad: [8, 8, 8] })!;
  assert(fit, "no fit across the two grids");
  // The blob must move up by 60 mm plus its own 4 mm / -2 mm offsets.
  assertAlmostEquals(fit.translationMm[2], 60, 2.5);
  assertAlmostEquals(fit.translationMm[0], -4, 2.5);
  assertAlmostEquals(fit.translationMm[1], 2, 2.5);
  // Sub-voxel on a 2 mm grid. This blob is only ~670 voxels; the real bones reach 0.9-1.7 mm
  // because they are 5,000 to 10,000, so the residual here is discretisation, not misalignment.
  assert(fit.rmsMm < 2.5, `surfaces ${fit.rmsMm.toFixed(2)} mm apart`);
});
