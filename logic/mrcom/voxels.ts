// The voxel digest: what makes reference mode verifiable.
//
// A referenced image is not carried in the bundle; it is re-reconstructed from the archive's own
// instances. The author's chunk hashes cannot be used to check that, because they depend on the
// chunking rule and the deflate level, which are not promises worth making across versions. So the
// bundle records a digest of the VOXELS instead, and the resolver asserts it.
//
// That is also why reference mode is render-lossless rather than byte-lossless: the scene is
// provably the same voxels, and the chunk hashes a resolver produces will differ from the
// author's. docs/MRCOM-SCENE-BUNDLE.md section 6.3 pins the definition:
//
//   sha256 over the reconstructed voxels, C order (z, y, x), AFTER the modality rescale,
//   in the array's native dtype, little-endian, with no padding between rows or slices.
//
// Pinned here rather than inline so the TypeScript side and tools/mrcom_check.py cannot drift.

import { sha256Bytes } from "../bytes.ts";

/** The typed arrays a reconstruction can produce. */
export type VoxelArray =
  | Int8Array
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

/** Is this platform little-endian? Every current target is, but the digest is defined, not assumed. */
function littleEndian(): boolean {
  return new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
}

/**
 * The bytes the digest is taken over: the array's own memory, byte-swapped if the platform is
 * big-endian, because the definition is little-endian regardless of where it runs.
 */
export function voxelBytes(voxels: VoxelArray): Uint8Array {
  const bytes = new Uint8Array(voxels.buffer, voxels.byteOffset, voxels.byteLength);
  const width = voxels.BYTES_PER_ELEMENT;
  if (width === 1 || littleEndian()) return bytes;
  const swapped = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += width) {
    for (let b = 0; b < width; b++) swapped[i + b] = bytes[i + width - 1 - b];
  }
  return swapped;
}

/**
 * The digest of a reconstructed volume's voxels.
 *
 * @param voxels the volume, C order (z, y, x), post-rescale, native dtype
 * @returns bare lowercase hex sha256, the form every MRCOM digest takes
 */
export async function voxelDigest(voxels: VoxelArray): Promise<string> {
  return await sha256Bytes(voxelBytes(voxels));
}

/** What a resolver checked, and what it found. Reported whole so a failure names every difference. */
export interface GeometryCheck {
  ok: boolean;
  problems: string[];
}

/**
 * Does a re-reconstruction match what the bundle recorded?
 *
 * Checked in the order a human would: the shape, then where it sits, then the voxels. The
 * tolerance on ijkToRAS is 1e-6 mm, which is far below anything a scanner expresses and far above
 * the float noise of recomputing the same matrix.
 *
 * @param recorded what the manifest says the author produced
 * @param actual what this reconstruction produced
 * @returns every difference found, not just the first
 */
export function checkGeometry(
  recorded: { dims?: [number, number, number]; ijkToRAS?: number[]; voxelDigest?: string },
  actual: { dims: [number, number, number]; ijkToRAS: number[]; voxelDigest: string },
): GeometryCheck {
  const problems: string[] = [];
  if (recorded.dims && recorded.dims.join("x") !== actual.dims.join("x")) {
    problems.push(`dims ${actual.dims.join("x")} but the bundle recorded ${recorded.dims.join("x")}`);
  }
  if (recorded.ijkToRAS) {
    const off = recorded.ijkToRAS
      .map((v, i) => Math.abs(v - (actual.ijkToRAS[i] ?? NaN)))
      .filter((d) => !(d <= 1e-6));
    if (off.length) {
      problems.push(
        `ijkToRAS differs by up to ${Math.max(...off).toExponential(2)} mm ` +
          `(recorded [${recorded.ijkToRAS.join(", ")}], got [${actual.ijkToRAS.join(", ")}])`,
      );
    }
  }
  if (recorded.voxelDigest && recorded.voxelDigest !== actual.voxelDigest) {
    problems.push(
      `voxelDigest ${actual.voxelDigest} but the bundle recorded ${recorded.voxelDigest}; ` +
        `the archive's pixels are not the ones the scene was authored over`,
    );
  }
  return { ok: problems.length === 0, problems };
}
