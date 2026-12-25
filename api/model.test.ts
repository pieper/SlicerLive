// deno test -A --no-check api/
// The sl scene model against a real LiveScene (no displayable managers, so no GPU): what a load
// writes, that every handle-level change is a scene write that lands in a node field and on the
// changes feed, and that the nodes are valid mrson.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { type Change, LiveScene } from "../render/livescene.ts";
import { LocalBlobStore } from "../logic/ingest.ts";
import { fetchZarrVolumeNative } from "../render/zarr.ts";
import { CT_VR_PRESETS } from "../render/ct-vr-presets.ts";
import { errorsOnly, formatIssues, validateScene } from "../mrson/validate.ts";
import { ID, type ImageData, type LabelData, SceneModel, segmentsOf, transferFunction } from "./model.ts";

const DIMS: [number, number, number] = [12, 10, 8];
function image(): ImageData {
  const vol = new Int16Array(DIMS[0] * DIMS[1] * DIMS[2]);
  for (let i = 0; i < vol.length; i++) vol[i] = (i % 97) * 20 - 1000;
  // 2 mm voxels, origin at (-12, -10, -8): the RAS box is [-13,11] x [-11,9] x [-9,7] (voxel corners)
  return { vol, dims: DIMS, ijkToRAS: [2, 0, 0, -12, 0, 2, 0, -10, 0, 0, 2, -8, 0, 0, 0, 1], win: 400, lev: 40, modality: "CT" };
}
function labels(): LabelData {
  const lab = new Uint8Array(DIMS[0] * DIMS[1] * DIMS[2]);
  lab.fill(1, 0, 100); lab.fill(2, 100, 130);
  return { lab, colors: [[1, 1, 0, 0], [2, 0, 0, 0]], names: { 1: "Kidney" } };
}
async function loaded(): Promise<{ m: SceneModel; live: LiveScene; feed: Change[]; store: LocalBlobStore }> {
  const live = new LiveScene("http://sl.invalid/mrson/", []);
  const store = new LocalBlobStore();
  const m = new SceneModel(live, store);
  m.ensureViewState();
  await m.setData(image(), labels(), { name: "test", info: { collection: "c" } });
  const feed: Change[] = [];
  live.subscribe((c) => feed.push(c));
  return { m, live, feed, store };
}
const types = (live: LiveScene) => [...live.nodes.values()].map((n) => n.type).sort();

Deno.test("a load is nodes in the LiveScene, and they are valid mrson", async () => {
  const { m, live } = await loaded();
  assertEquals(types(live), ["camera", "crosshair", "image", "interaction", "markup", "scalarVolumeDisplay", "segmentation", "sliceComposite", "sliceComposite", "sliceComposite", "transferFunction", "volumeRenderingDisplay"]);
  const issues = errorsOnly(validateScene({ mrson: 0, nodes: Object.fromEntries(live.nodes) }));
  assertEquals(issues.length, 0, formatIssues(issues));
  // the composites show the image; the display carries the loader's window, not an automatic one
  for (const c of live.nodes.values()) if (c.type === "sliceComposite") assertEquals(c.refs!.background, [m.image!.id]);
  assertEquals([m.window, m.level, m.display!.autoWindowLevel], [400, 40, false]);
  assertEquals(m.bounds, [[-13, -11, -9], [11, 9, 7]]);
  assertEquals([m.modality, m.info.collection, m.dims], ["CT", "c", DIMS]);
  // the voxels are reachable the way a displayable manager reaches them
  const back = await fetchZarrVolumeNative(live.blobBase(), m.image!.zarr as never);
  assertEquals(back.data[5], image().vol[5]);
  const seg = await fetchZarrVolumeNative(live.blobBase(), m.segmentationNode!.zarr as never);
  assertEquals([seg.data[0], seg.data[110], seg.data[200]], [1, 2, 0]);
});

Deno.test("segments: counts, a colour for one that has none, big ones start faded", () => {
  const s = segmentsOf(labels());
  assertEquals(s.map((x) => [x.labelValue, x.name, x.voxels, x.opacity]), [[1, "Kidney", 100, 1], [2, "Segment 2", 30, 1]]);
  assert(s[1].color.some((c) => c > 0), "black gets a generated colour");
  const lab = new Uint8Array(1000).fill(1); lab.fill(2, 0, 5);
  const big = segmentsOf({ lab, colors: [[1, 1, 1, 1], [2, 1, 0, 0]], names: {} });
  assertEquals(big.map((x) => [x.opacity, x.visible]), [[0, false], [1, true]]);
});

Deno.test("window/level is the display node; the grayscale rendering follows it", async () => {
  const { m, live, feed } = await loaded();
  m.setWindowLevel(1500, -600);
  assertEquals([m.display!.window, m.display!.level], [1500, -600]);
  const tf = live.nodes.get(ID.transferFunction)!;
  assertEquals((tf.colorStops as { value: number }[]).map((s) => s.value), [-1350, 150]);
  // local writes carry their op on the feed, which is what a LiveSync peer would replicate
  assert(feed.filter((c) => c.type === "scalarVolumeDisplay").every((c) => c.op && c.origin === "local"));
  const n = feed.length;
  m.setWindowLevel(1500, -600);
  assertEquals(feed.length, n, "an unchanged value is not written again");
});

Deno.test("rendering: preset, shift and opacity are fields; the transfer function is derived from them", async () => {
  const { m, live } = await loaded();
  const bone = CT_VR_PRESETS.find((p) => p.name === "CT-Bone")!;
  m.setRendering({ preset: "CT-Bone", shift: 100, opacity: 0.5 });
  assertEquals(m.rendering, { opacity: 0.5, preset: "CT-Bone", shift: 100, crop: false, cropBox: false });
  const tf = live.nodes.get(ID.transferFunction)!;
  assertEquals((tf.scalarOpacity as { value: number; opacity: number }[])[2], { value: bone.opacityTF[2][0] + 100, opacity: bone.opacityTF[2][1] * 0.5 });
  assertEquals(tf, { ...tf, ...transferFunction({ preset: "CT-Bone", shift: 100, opacity: 0.5, window: 400, level: 40 }) });
  m.setRendering({ opacity: 0 });
  assertEquals(m.renderingNode!.visible, false, "0 hides it");
  m.setRendering({ opacity: 1, crop: true, cropBox: true });
  assertEquals([m.renderingNode!.visible, m.renderingNode!.cropEnabled, live.nodes.get(ID.cropBox)!.visible], [true, true, true]);
  assertEquals(m.renderingNode!.refs!.roi, [ID.cropBox]);
});

Deno.test("segmentation: opacities, fill and outline are fields of the segmentation node", async () => {
  const { m, feed } = await loaded();
  m.setSegmentOpacities([[1, 0.4], [2, 0]]);
  assertEquals(m.segments.map((s) => [s.opacity, s.visible]), [[0.4, true], [0, false]]);
  assertEquals(feed.filter((c) => c.type === "segmentation").length, 1, "one write for the batch");
  m.setSegmentation({ opacity: 0.5, fill: 0.2, outline: true });
  const n = m.segmentationNode!;
  assertEquals([n.opacity3D, n.fill2D, n.outline2D], [0.5, { visible: false, opacity: 0.2 }, { visible: true, opacity: 1 }]);
  assertEquals(m.segmentation, { opacity: 0.5, fill: 0.2, outline: true });
});

Deno.test("tool, camera and focus are the interaction, camera and slice view nodes", async () => {
  const { m, live } = await loaded();
  assertEquals(m.tool, "scroll");
  m.tool = "windowLevel";
  assertEquals([live.nodes.get(ID.interaction)!.mode, m.tool], ["adjustWindowLevel", "windowLevel"]);
  m.tool = "zoom";
  assertEquals([live.nodes.get(ID.interaction)!.mode, live.nodes.get(ID.interaction)!.leftDrag, m.tool], ["viewTransform", "zoom", "zoom"]);

  assertEquals(m.camera.focalPoint, [-1, -1, -1]);   // framed on the image by the load
  m.setCamera({ position: [1, 2, 3], viewAngle: 45 });
  assertEquals([live.nodes.get(ID.camera)!.position, live.nodes.get(ID.camera)!.viewAngle], [[1, 2, 3], 45]);

  assertEquals(m.focus, [-1, -1, -1]);               // no slice views yet: the image centre
  // the slice nodes a view writes (render/moduleserver/live-views.ts ensureNativeSlices)
  live.write({ op: "put", id: "nativeSlice-Red", node: { type: "view", id: "nativeSlice-Red", kind: "slice", layoutName: "Red", orientation: "Axial", sliceToRAS: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 4, 0, 0, 0, 1] } });
  live.write({ op: "put", id: "nativeSlice-Yellow", node: { type: "view", id: "nativeSlice-Yellow", kind: "slice", layoutName: "Yellow", orientation: "Sagittal", sliceToRAS: [0, 0, 1, 7, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1] } });
  assertEquals(m.focus, [7, -1, 4]);
  m.showCrosshair([0, 5, 0]);
  assertEquals(m.focus, [7, 5, 4], "an axis no view covers comes from the crosshair");
});

Deno.test("a second load replaces the data nodes and forgets the old chunks", async () => {
  const { m, live, store } = await loaded();
  const firstImage = m.image!.id, firstChunks = Object.values((m.image!.zarr as { chunkHashes: Record<string, string> }).chunkHashes);
  m.tool = "pan";
  const other = image(); other.vol[0] = 1234;
  await m.setData(other, undefined);
  assert(!live.nodes.has(firstImage) && m.image && m.image.id !== firstImage);
  assert(!live.nodes.has(ID.segmentation) && m.segments.length === 0);
  assertEquals(types(live).filter((t) => t === "image" || t === "sliceComposite").length, 4);
  assert(firstChunks.every((h) => !store.has(h)), "old chunks are dropped");
  assertEquals(m.tool, "pan", "view state survives a load");
});
