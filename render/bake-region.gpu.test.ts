// T2: the region bake must be byte-identical to the full bake it replaces.
//   deno test -A --unstable-webgpu render/bake-region.gpu.test.ts
//
// This is the GPU half of the live paint path: a brush stamp uploads only the box it touched
// (ColorizeBaker.updateRegion) and re-colorizes only that box (bakeInto's `region`). The bake has
// to land on exactly the bytes a whole-volume re-upload and re-bake would have produced, or paint
// looks right while it is being drawn and changes the moment anything triggers a full bake.
import { assert, assertEquals } from "../mrson/assert.ts";
import { ColorizeBaker } from "./bake.ts";
import { initDevice } from "./device.ts";

const hasGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;

// Columns are 32 wide so a row of rgba16float is 256 bytes - copyTextureToBuffer's alignment.
const DIMS: [number, number, number] = [32, 12, 8];
const BOX = { lo: [6, 3, 2] as [number, number, number], hi: [11, 7, 4] as [number, number, number] };

/** Values exactly representable in binary16, so the comparison can stay on raw bytes. */
function palette(): Float32Array {
  const p = new Float32Array(256 * 4);
  p.set([0.5, 0.25, 0.75, 1], 4);       // label 1
  p.set([0.125, 1, 0.5, 1], 8);         // label 2
  return p;
}

function target(dev: GPUDevice): GPUTexture {
  return dev.createTexture({
    size: DIMS, dimension: "3d", format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  });
}

async function readBack(dev: GPUDevice, tex: GPUTexture): Promise<Uint16Array> {
  const [dx, dy, dz] = DIMS, bytesPerRow = dx * 8;
  const buf = dev.createBuffer({ size: bytesPerRow * dy * dz, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = dev.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow, rowsPerImage: dy }, DIMS);
  dev.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const out = new Uint16Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return out;
}

/** Fill `box` of a fresh labelmap with `label`, the way a brush stamp would. */
function labelmapWith(label: number): Uint8Array {
  const [dx, dy] = DIMS;
  const m = new Uint8Array(DIMS[0] * DIMS[1] * DIMS[2]);
  for (let k = BOX.lo[2]; k <= BOX.hi[2]; k++) {
    for (let j = BOX.lo[1]; j <= BOX.hi[1]; j++) {
      for (let i = BOX.lo[0]; i <= BOX.hi[0]; i++) m[k * dx * dy + j * dx + i] = label;
    }
  }
  return m;
}

Deno.test({ name: "crisp region bake == full re-upload + full bake, byte for byte", ignore: !hasGpu, sanitizeResources: false, sanitizeOps: false, async fn() {
  const { device: dev } = await initDevice();
  const pal = palette();
  const empty = new Uint8Array(DIMS[0] * DIMS[1] * DIMS[2]);
  const edited = labelmapWith(1);

  // the live path: upload + bake the touched box only
  const live = new ColorizeBaker(dev, empty, DIMS);
  const liveOut = target(dev);
  live.bakeInto(liveOut, pal, 0);                       // the empty starting state
  live.updateRegion(edited, BOX.lo, BOX.hi);
  live.bakeInto(liveOut, pal, 0, BOX);

  // the reference: the whole labelmap, the whole bake
  const full = new ColorizeBaker(dev, edited, DIMS);
  const fullOut = target(dev);
  full.bakeInto(fullOut, pal, 0);

  const a = await readBack(dev, liveOut), b = await readBack(dev, fullOut);
  assertEquals(a.length, b.length);
  let diff = -1;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diff = i; break; }
  assertEquals(diff, -1, diff < 0 ? "" : `first difference at half-word ${diff} (voxel ${diff >> 2})`);

  // and the bake really did something: the box is opaque, outside it is not
  const [dx, dy] = DIMS;
  const alphaAt = (i: number, j: number, k: number) => a[(k * dx * dy + j * dx + i) * 4 + 3];
  assertEquals(alphaAt(BOX.lo[0], BOX.lo[1], BOX.lo[2]), 0x3c00, "inside the box: alpha 1.0");
  assertEquals(alphaAt(BOX.lo[0] - 1, BOX.lo[1], BOX.lo[2]), 0, "just outside: alpha 0");

  liveOut.destroy(); fullOut.destroy(); live.destroy(); full.destroy(); dev.destroy();
} });

Deno.test({ name: "a region bake leaves the rest of the volume exactly as it was", ignore: !hasGpu, sanitizeResources: false, sanitizeOps: false, async fn() {
  const dev = (await initDevice()).device;
  const pal = palette();
  // Start from a volume painted with label 2 EVERYWHERE, then repaint the box with label 1. If the
  // region bake overreached, the label-2 colour outside the box would be gone.
  const [dx, dy] = DIMS;
  const base = new Uint8Array(DIMS[0] * DIMS[1] * DIMS[2]).fill(2);
  const baker = new ColorizeBaker(dev, base, DIMS);
  const out = target(dev);
  baker.bakeInto(out, pal, 0);

  const edited = base.slice();
  for (let k = BOX.lo[2]; k <= BOX.hi[2]; k++) {
    for (let j = BOX.lo[1]; j <= BOX.hi[1]; j++) {
      for (let i = BOX.lo[0]; i <= BOX.hi[0]; i++) edited[k * dx * dy + j * dx + i] = 1;
    }
  }
  baker.updateRegion(edited, BOX.lo, BOX.hi);
  baker.bakeInto(out, pal, 0, BOX);

  const got = await readBack(dev, out);
  const red = (i: number, j: number, k: number) => got[(k * dx * dy + j * dx + i) * 4];
  assertEquals(red(BOX.lo[0], BOX.lo[1], BOX.lo[2]), 0x3800, "box repainted to label 1 (r = 0.5)");
  assertEquals(red(0, 0, 0), 0x3000, "outside, label 2 survives (r = 0.125)");
  assertEquals(red(dx - 1, dy - 1, DIMS[2] - 1), 0x3000, "including the far corner");

  out.destroy(); baker.destroy(); dev.destroy();
} });

Deno.test({ name: "a region that falls outside the volume is a no-op, not a crash", ignore: !hasGpu, sanitizeResources: false, sanitizeOps: false, async fn() {
  const dev = (await initDevice()).device;
  const pal = palette();
  const baker = new ColorizeBaker(dev, labelmapWith(1), DIMS);
  const out = target(dev);
  baker.bakeInto(out, pal, 0);
  const before = await readBack(dev, out);

  // A brush stamp near a face produces a box that runs past it; clamping must handle it, and a box
  // wholly outside must do nothing at all.
  baker.updateRegion(labelmapWith(2), [-4, -4, -4], [2, 2, 2]);        // clamped
  baker.updateRegion(labelmapWith(2), [DIMS[0] + 2, 0, 0], [DIMS[0] + 9, 4, 4]);   // fully outside
  baker.bakeInto(out, pal, 0, { lo: [DIMS[0] + 2, 0, 0], hi: [DIMS[0] + 9, 4, 4] });
  const after = await readBack(dev, out);
  let same = true;
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) { same = false; break; }
  assert(same, "a bake of a box outside the volume changed nothing");

  out.destroy(); baker.destroy(); dev.destroy();
} });
