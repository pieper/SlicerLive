// T1: the display channel's contract (logic/paint-bus.ts).
//
// What the renderer relies on, and what would silently break live paint if it regressed: a region
// event per stroke carrying a box that really does contain the stamped voxels, delivered
// SYNCHRONOUSLY (so the box reaches the GPU before the stroke returns), a commit event that names
// the descriptor about to be patched (so the display can skip re-reading its own work), and a reset
// when the resident labelmap is dropped (so that claim expires).
import { assert, assertEquals } from "../mrson/assert.ts";
import { LiveScene } from "../render/livescene.ts";
import { loadVolumeIntoScene, LocalBlobStore } from "./ingest.ts";
import { clearPaintListeners, onPaint, type PaintEvent } from "./paint-bus.ts";
import { commitPaint, createSegmentation, invalidatePaintCache, paintStroke } from "./segmentation-editor.ts";
import type { Vec3 } from "../render/mat4.ts";

const DIMS: [number, number, number] = [32, 32, 8];
const BRUSH = { segment: 1, radiusMm: 2, mode: "add" as const, sphere: true };
const STROKE = [[8, 8, 3], [16, 8, 3]] as unknown as Vec3[];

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

function record(): { events: PaintEvent[]; stop: () => void } {
  const events: PaintEvent[] = [];
  const stop = onPaint((e) => events.push(e));
  return { events, stop };
}

Deno.test("a stroke publishes a box that contains every voxel it painted", async () => {
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  const { events, stop } = record();
  try {
    await paintStroke(live, segId, STROKE, BRUSH);
    const regions = events.filter((e) => e.kind === "region");
    assertEquals(regions.length, 1, "one region event per stroke");
    const r = regions[0];
    if (r.kind !== "region") throw new Error("unreachable");
    assertEquals(r.segId, segId);
    assertEquals(r.dims, DIMS);
    assert(r.voxels > 0, `the live count is published (${r.voxels})`);

    // The box is the renderer's upload extent, so a painted voxel outside it would never appear.
    const [nx, ny] = DIMS;
    let found = 0;
    for (let k = 0; k < DIMS[2]; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          if (!r.labelmap[k * nx * ny + j * nx + i]) continue;
          found++;
          assert(
            i >= r.lo[0] && i <= r.hi[0] && j >= r.lo[1] && j <= r.hi[1] && k >= r.lo[2] && k <= r.hi[2],
            `painted voxel (${i},${j},${k}) is inside the published box ${JSON.stringify([r.lo, r.hi])}`,
          );
        }
      }
    }
    assertEquals(found, r.voxels, "the published count matches the labelmap");
  } finally { stop(); clearPaintListeners(); }
});

Deno.test("a warm brush publishes its box in the pointer event's own task", async () => {
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  // Warm the cache. The first stroke of a session must await the labelmap; every one after it must
  // not, or the region event lands a task late and the paint shows up a frame behind the hand.
  await paintStroke(live, segId, [[2, 2, 1]] as unknown as Vec3[], BRUSH);

  let seen = false;
  const stop = onPaint((e) => { if (e.kind === "region") seen = true; });
  try {
    const pending = paintStroke(live, segId, STROKE, BRUSH);
    assert(seen, "the renderer has the box without waiting for a microtask");
    await pending;
  } finally { stop(); clearPaintListeners(); }
});

Deno.test("commit names the descriptor it is about to patch, and does so before patching", async () => {
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  await paintStroke(live, segId, STROKE, BRUSH);

  let zarrAtCommit: unknown;
  let nodeZarrAtCommit: unknown;
  const stop = onPaint((e) => {
    if (e.kind !== "commit") return;
    zarrAtCommit = e.zarr;
    nodeZarrAtCommit = live.nodes.get(segId)?.zarr;   // still the PREVIOUS descriptor
  });
  try {
    await commitPaint(live, store, segId);
    const patched = live.nodes.get(segId)?.zarr;
    assertEquals(JSON.stringify(zarrAtCommit), JSON.stringify(patched), "commit named the patched descriptor");
    assert(
      JSON.stringify(nodeZarrAtCommit) !== JSON.stringify(patched),
      "commit is announced before the patch, so the display can recognize it as it arrives",
    );
  } finally { stop(); clearPaintListeners(); }
});

Deno.test("dropping the resident labelmap resets the display's claim to be current", async () => {
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  await paintStroke(live, segId, STROKE, BRUSH);
  const { events, stop } = record();
  try {
    invalidatePaintCache(segId);
    assertEquals(events.map((e) => e.kind), ["reset"]);
    assertEquals((events[0] as { segId?: string }).segId, segId);

    // Dropping every segmentation must reach a display watching any one of them.
    events.length = 0;
    invalidatePaintCache();
    assertEquals(events.map((e) => e.kind), ["reset"]);
    assertEquals((events[0] as { segId?: string }).segId, undefined, "no id = all of them");
  } finally { stop(); clearPaintListeners(); }
});

Deno.test("a listener that throws does not break the stroke or the listeners after it", async () => {
  const { live, store, imageId } = await scene();
  const { segId } = await createSegmentation(live, store, imageId);
  let reached = false;
  const a = onPaint(() => { throw new Error("one display blew up"); });
  const b = onPaint(() => { reached = true; });
  try {
    await paintStroke(live, segId, STROKE, BRUSH);
    assert(reached, "the second listener still ran");
  } finally { a(); b(); clearPaintListeners(); }
});
