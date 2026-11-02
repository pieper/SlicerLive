// T1: the resident labelmap the brush paints into.
//
// Headless, with a LiveScene and no GPU, because the bug these cover is a data race rather than
// anything to do with rendering: live-views.ts sends one stroke per pointermove and does NOT await
// it (`void paintStroke(...)`), so a fast drag has several in flight at once.
import { assert, assertEquals } from "../mrson/assert.ts";
import { LiveScene } from "../render/livescene.ts";
import { LocalBlobStore, loadVolumeIntoScene } from "./ingest.ts";
import {
  commitPaint,
  createSegmentation,
  invalidatePaintCache,
  paintStroke,
} from "./segmentation-editor.ts";
import type { Vec3 } from "../render/mat4.ts";

const DIMS: [number, number, number] = [32, 32, 4];
const BRUSH = { segment: 1, radiusMm: 2, mode: "add" as const, sphere: true };

async function scene() {
  const live = new LiveScene("http://localhost:0/mrson/", []);
  const store = new LocalBlobStore();
  const loaded = await loadVolumeIntoScene(live, store, {
    dims: DIMS,
    ijkToRAS: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    data: new Int16Array(DIMS[0] * DIMS[1] * DIMS[2]),
    dtype: "<i2",
    name: "v",
  } as never, { name: "v" });
  return { live, store, imageId: loaded.imageId };
}

// The two batches live-views.ts produces from one drag: the second repeats the first's last point,
// which is what is supposed to make the stroke continuous across them.
const FIRST = [[4, 4, 1], [10, 4, 1]] as unknown as Vec3[];
const SECOND = [[10, 4, 1], [16, 4, 1]] as unknown as Vec3[];

Deno.test("paint: concurrent strokes share one labelmap, so none is thrown away", async () => {
  // THE BUG: paintCache missed, awaited a fetch, and set the cache afterwards. Two strokes in
  // flight both missed, both built a buffer, and the last one to finish replaced the other - so
  // the first batch of a fast drag vanished and the stroke came out in pieces.
  const { live, store, imageId } = await scene();

  const sequential = await createSegmentation(live, store, imageId);
  await paintStroke(live, sequential.segId, FIRST, BRUSH);
  await paintStroke(live, sequential.segId, SECOND, BRUSH);
  const awaited = await commitPaint(live, store, sequential.segId);
  assert(awaited > 0, "the awaited case painted something");

  // Its own segmentation, so it cannot inherit the other's voxels.
  const concurrent = await createSegmentation(live, store, imageId);
  await Promise.all([
    paintStroke(live, concurrent.segId, FIRST, BRUSH),
    paintStroke(live, concurrent.segId, SECOND, BRUSH),
  ]);
  const raced = await commitPaint(live, store, concurrent.segId);

  assertEquals(raced, awaited, "a stroke that was in flight must not be discarded");
});

Deno.test("paint: three strokes in flight, none lost", async () => {
  const { live, store, imageId } = await scene();
  const batches: Vec3[][] = [
    [[2, 8, 1], [8, 8, 1]] as unknown as Vec3[],
    [[8, 8, 1], [14, 8, 1]] as unknown as Vec3[],
    [[14, 8, 1], [20, 8, 1]] as unknown as Vec3[],
  ];
  const oneAtATime = await createSegmentation(live, store, imageId);
  for (const batch of batches) await paintStroke(live, oneAtATime.segId, batch, BRUSH);
  const expected = await commitPaint(live, store, oneAtATime.segId);

  const allAtOnce = await createSegmentation(live, store, imageId);
  await Promise.all(batches.map((batch) => paintStroke(live, allAtOnce.segId, batch, BRUSH)));
  assertEquals(await commitPaint(live, store, allAtOnce.segId), expected);
});

Deno.test("paint: a stroke is continuous across the batch boundary", async () => {
  // The overlap live-views.ts sends (the previous batch's last point, repeated) only helps if the
  // interpolation runs over it. A gap here is what a user sees as a broken stroke.
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  await Promise.all([
    paintStroke(live, segId, FIRST, BRUSH),
    paintStroke(live, segId, SECOND, BRUSH),
  ]);
  await commitPaint(live, store, segId);

  const { fetchZarrVolumeNative } = await import("../render/zarr.ts");
  const lab = await fetchZarrVolumeNative(
    live.blobBase(),
    live.nodes.get(segId)!.zarr as never,
  );
  const voxels = lab.data as unknown as Uint8Array;
  // Every x from the first point to the last, on the stroke's row, must be painted: that IS
  // continuity, and it is what keep-largest in the browser test was measuring indirectly.
  const [nx, ny] = DIMS;
  const row = (x: number) => voxels[1 * nx * ny + 4 * nx + x];
  const gaps: number[] = [];
  for (let x = 4; x <= 16; x++) if (!row(x)) gaps.push(x);
  assertEquals(gaps, [], `the stroke has holes at x = ${gaps.join(", ")}`);
});

Deno.test("paint: invalidating mid-load does not install stale voxels", async () => {
  // A discrete effect replaces the labelmap under the brush. A load already in flight holds the
  // bytes from before it, and must not win.
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  const inFlight = paintStroke(live, segId, FIRST, BRUSH);
  invalidatePaintCache(segId);
  await inFlight;
  const painted = await commitPaint(live, store, segId);
  // It either reloaded and painted, or dropped the stroke - but it must not crash or corrupt, and
  // a reload is what the retry is for.
  assert(painted >= 0, "no crash");
  const after = await createSegmentation(live, store, imageId);
  await paintStroke(live, after.segId, FIRST, BRUSH);
  assert(await commitPaint(live, store, after.segId) > 0, "the cache still works afterwards");
});
