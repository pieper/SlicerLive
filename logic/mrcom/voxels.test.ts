// T1: the voxel digest definition.
//
// This is a WIRE FORMAT, not an implementation detail: tools/mrcom_check.py recomputes it in
// Python and has to agree byte for byte, so the definition is pinned here against hand-computed
// values rather than against whatever the code happens to do.
import { assert, assertEquals } from "../../mrson/assert.ts";
import { checkGeometry, voxelBytes, voxelDigest } from "./voxels.ts";

/** sha256 of the same bytes, computed independently of the module under test. */
async function sha256(bytes: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("voxelDigest: little-endian, native dtype, unpadded - the bytes, nothing else", async () => {
  const voxels = new Int16Array([-1024, 0, 1, 32767]);
  // Little-endian int16: 00 FC | 00 00 | 01 00 | FF 7F
  const expected = new Uint8Array([0x00, 0xfc, 0x00, 0x00, 0x01, 0x00, 0xff, 0x7f]);
  assertEquals(Array.from(voxelBytes(voxels)), Array.from(expected));
  assertEquals(await voxelDigest(voxels), await sha256(expected));
});

Deno.test("voxelDigest: a bare hex sha256, like every other MRCOM digest", async () => {
  const digest = await voxelDigest(new Uint8Array([1, 2, 3]));
  assert(/^[0-9a-f]{64}$/.test(digest), `bare lowercase hex, got ${digest}`);
  assertEquals(digest.startsWith("sha256-"), false, "LO is 64 chars; the prefix would not fit");
});

Deno.test("voxelDigest: the dtype is part of the value", async () => {
  // The same numbers in a different type are different voxels, and must not collide.
  const asInt16 = await voxelDigest(new Int16Array([1, 2, 3]));
  const asUint8 = await voxelDigest(new Uint8Array([1, 2, 3]));
  const asFloat32 = await voxelDigest(new Float32Array([1, 2, 3]));
  assertEquals(new Set([asInt16, asUint8, asFloat32]).size, 3);
});

Deno.test("voxelDigest: a view into a larger buffer digests only its own window", async () => {
  // reconstructSeries can hand back a subarray; digesting the whole backing store would be wrong.
  const backing = new Int16Array([9, 9, 1, 2, 3, 9]);
  const view = backing.subarray(2, 5);
  assertEquals(await voxelDigest(view), await voxelDigest(new Int16Array([1, 2, 3])));
});

Deno.test("checkGeometry: reports every difference, not just the first", () => {
  const check = checkGeometry(
    { dims: [4, 3, 5], ijkToRAS: [1, 0, 0, 0], voxelDigest: "a".repeat(64) },
    { dims: [4, 3, 6], ijkToRAS: [1, 0, 0, 9], voxelDigest: "b".repeat(64) },
  );
  assertEquals(check.ok, false);
  assertEquals(check.problems.length, 3, check.problems.join(" | "));
  assert(check.problems[0].includes("4x3x6") && check.problems[0].includes("4x3x5"));
  assert(check.problems[1].includes("ijkToRAS"));
  assert(check.problems[2].includes("voxelDigest"));
});

Deno.test("checkGeometry: 1e-6 mm of float noise is not a mismatch", () => {
  const recorded = [-0.5, 0, 0, 10, 0, -0.8, 0, 20, 0, 0, 2, 5, 0, 0, 0, 1];
  const noisy = recorded.map((v, i) => (i === 3 ? v + 1e-9 : v));
  assertEquals(
    checkGeometry({ ijkToRAS: recorded }, {
      dims: [4, 3, 5],
      ijkToRAS: noisy,
      voxelDigest: "",
    }).ok,
    true,
  );
  // a tenth of a millimetre is not noise
  assertEquals(
    checkGeometry({ ijkToRAS: recorded }, {
      dims: [4, 3, 5],
      ijkToRAS: recorded.map((v, i) => (i === 3 ? v + 0.1 : v)),
      voxelDigest: "",
    }).ok,
    false,
  );
});

Deno.test("checkGeometry: what the bundle does not record is not checked", () => {
  // An older producer may have written dims but no digest. That is a gap to report (resolve.ts
  // does), not a mismatch to fail on here.
  assertEquals(
    checkGeometry({}, { dims: [1, 1, 1], ijkToRAS: [1], voxelDigest: "a".repeat(64) }).ok,
    true,
  );
});
