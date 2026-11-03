// Native segmentation editor (W5) — create a segmentation over a source volume and apply the Segment Editor
// effects (logic/segment-effects.ts) by materializing the new labelmap: fetch the current labelmap zarr,
// run the effect, re-upload as a content-addressed zarr, and patch the segmentation node's `zarr` so the
// SegmentationDisplayableManager re-bakes. Discrete-effect editing (threshold/islands/smoothing/margin);
// interactive paint stays on the GPU EditableSegmentation path. This is where W5 materializes voxels — the
// unified field-op backend will host these ops (GPU + out-of-core) later.
import type { LiveScene } from "../render/livescene.ts";
import type { MrsonNode } from "../render/mrson.ts";
import type { ZarrDesc } from "../render/zarr.ts";
import { fetchZarrVolumeNative } from "../render/zarr.ts";
import { chunksForBox, LocalBlobStore, volumeToZarr } from "./ingest.ts";
import { applyAutoThreshold, applyIslands, applyLogical, applyMargin, applySmoothing, applyThreshold, segmentStatistics, type LogicalOp, type OverwriteMode, type SegmentStats } from "./segment-effects.ts";
import type { ThresholdMethod } from "../algorithms/kernels/auto-threshold.ts";
import { applyRowMajor, type Vec3 } from "../render/mat4.ts";
import { emitPaint } from "./paint-bus.ts";
import { telemetry } from "./telemetry.ts";
import { smoothStroke } from "./stroke-path.ts";
import { invertRowMajor } from "./transforms.ts";

let segSeq = 0;
// Slicer default new-segment colours (GenericAnatomyColors sequence, from vtkSegment defaults).
const SEG_PALETTE = [[0.502, 0.6824, 0.502], [0.9451, 0.8392, 0.5686], [0.6941, 0.4784, 0.3961], [0.4353, 0.7216, 0.8235], [0.8471, 0.3961, 0.3098], [0.8667, 0.5098, 0.3961]];

async function emptyLabelmap(store: LocalBlobStore, dims: [number, number, number]): Promise<ZarrDesc> {
  const { desc, blobs } = await volumeToZarr(new Uint8Array(dims[0] * dims[1] * dims[2]), dims, "|u1");
  store.add(blobs);
  return desc;
}

/** Create a segmentation node (empty labelmap matching the source geometry) + one segment. */
export async function createSegmentation(live: LiveScene, store: LocalBlobStore, sourceImageId: string, opts: { name?: string } = {}): Promise<{ segId: string; segment: number }> {
  const src = live.nodes.get(sourceImageId); if (!src) throw new Error("no source image " + sourceImageId);
  const dims = src.dims as [number, number, number];
  const zarr = await emptyLabelmap(store, dims);
  const segId = `local-segmentation-${++segSeq}`;
  const node: MrsonNode = {
    type: "segmentation", id: segId, name: opts.name ?? "Segmentation", frame: "RAS", dims,
    ijkToRAS: src.ijkToRAS, zarr, refs: { source: [sourceImageId] },
    segments: [{ labelValue: 1, name: "Segment_1", color: SEG_PALETTE[0], visible: true }],
    visible: true, opacity: 1, source: { mrmlClass: "vtkMRMLSegmentationNode" }, origin: { local: true },
  } as unknown as MrsonNode;
  live.write({ op: "put", id: segId, node });
  return { segId, segment: 1 };
}

/** Append a new segment; returns its label value. */
export function addSegment(live: LiveScene, segId: string, opts: { name?: string; color?: number[] } = {}): number {
  const n = live.nodes.get(segId); if (!n) throw new Error("no segmentation " + segId);
  const segs = ((n.segments as { labelValue: number }[] | undefined) ?? []).slice();
  const labelValue = segs.reduce((m, s) => Math.max(m, s.labelValue), 0) + 1;
  segs.push({ labelValue, name: opts.name ?? `Segment_${labelValue}`, color: opts.color ?? SEG_PALETTE[(labelValue - 1) % SEG_PALETTE.length], visible: true } as unknown as { labelValue: number });
  live.write({ op: "patch", id: segId, path: "#/segments", value: segs });
  return labelValue;
}

export interface EffectParams {
  segment: number; overwrite?: OverwriteMode;
  // threshold
  lower?: number; upper?: number; autoMethod?: ThresholdMethod;
  // islands
  islands?: "keepLargest" | "removeSmall"; minSize?: number;
  // smoothing
  smooth?: "median" | "open" | "close"; radiusVoxels?: number;
  // margin
  marginMm?: number;
  // logical
  logical?: LogicalOp; other?: number;
}

/** Apply an effect, materialize the new labelmap, patch the segmentation node. Returns the segment's voxel count. */
export async function applyEffect(live: LiveScene, store: LocalBlobStore, segId: string, effect: "threshold" | "autoThreshold" | "islands" | "smoothing" | "margin" | "logical", params: EffectParams): Promise<{ voxels: number; threshold?: number }> {
  const seg = live.nodes.get(segId); if (!seg?.zarr) throw new Error("no segmentation " + segId);
  const dims = seg.dims as [number, number, number];
  const lab = await fetchZarrVolumeNative(live.blobBase(), seg.zarr as ZarrDesc);
  const labelmap = lab.data instanceof Uint8Array ? lab.data : Uint8Array.from(lab.data as ArrayLike<number>);

  let out: Uint8Array, threshold: number | undefined;
  if (effect === "threshold" || effect === "autoThreshold") {
    const srcId = ((seg.refs as Record<string, string[]> | undefined)?.source ?? [])[0];
    const srcNode = srcId ? live.nodes.get(srcId) : undefined;
    if (!srcNode?.zarr) throw new Error("threshold needs a source volume");
    const src = await fetchZarrVolumeNative(live.blobBase(), srcNode.zarr as ZarrDesc);
    if (effect === "autoThreshold") { const r = applyAutoThreshold(labelmap, src.data, dims, { segment: params.segment, overwrite: params.overwrite, method: params.autoMethod ?? "otsu" }); out = r.labelmap; threshold = r.threshold; }
    else out = applyThreshold(labelmap, src.data, dims, { segment: params.segment, overwrite: params.overwrite, lower: params.lower ?? 0, upper: params.upper ?? 0 });
  } else if (effect === "islands") {
    out = applyIslands(labelmap, dims, { segment: params.segment, overwrite: params.overwrite, operation: params.islands ?? "keepLargest", minSize: params.minSize });
  } else if (effect === "smoothing") {
    out = applySmoothing(labelmap, dims, { segment: params.segment, overwrite: params.overwrite, method: params.smooth ?? "median", radiusVoxels: params.radiusVoxels });
  } else if (effect === "logical") {
    out = applyLogical(labelmap, dims, { segment: params.segment, overwrite: params.overwrite, operation: params.logical ?? "union", other: params.other });
  } else {
    const sp = spacingFromIjkToRAS(seg.ijkToRAS as number[]);
    out = applyMargin(labelmap, dims, { segment: params.segment, overwrite: params.overwrite, marginMm: params.marginMm ?? 0, spacingMm: sp });
  }

  const { desc, blobs } = await volumeToZarr(out, dims, "|u1");
  store.add(blobs);
  live.write({ op: "patch", id: segId, path: "#/zarr", value: desc });
  invalidatePaintCache(segId);
  let voxels = 0; for (let i = 0; i < out.length; i++) if (out[i] === params.segment) voxels++;
  return { voxels, threshold };
}

function spacingFromIjkToRAS(m: number[]): [number, number, number] {
  const col = (c: number): number => Math.hypot(m[c], m[4 + c], m[8 + c]);
  return [col(0), col(1), col(2)];
}


/** Per-segment statistics (voxel count, volume mm^3, bounds) for a segmentation. */
export async function computeStats(live: LiveScene, segId: string): Promise<SegmentStats[]> {
  const seg = live.nodes.get(segId); if (!seg?.zarr) return [];
  const dims = seg.dims as [number, number, number];
  const lab = await fetchZarrVolumeNative(live.blobBase(), seg.zarr as ZarrDesc);
  const labelmap = lab.data instanceof Uint8Array ? lab.data : Uint8Array.from(lab.data as ArrayLike<number>);
  const labels = ((seg.segments as { labelValue: number }[] | undefined) ?? []).map((x) => x.labelValue);
  return segmentStatistics(labelmap, dims, labels, spacingFromIjkToRAS(seg.ijkToRAS as number[]));
}
// ── native paint/erase (W5): a resident CPU labelmap painted in-place during a stroke, re-uploaded on a
//    throttle. Fast sphere/disk rasterization in voxel space; the display re-bakes when #/zarr is patched.
interface PaintCache {
  labelmap: Uint8Array; dims: [number, number, number]; ijkToRAS: number[]; invIjk: number[]; spacing: Vec3;
  dirty: boolean;
  /** The commit currently encoding, so the next one QUEUES behind it instead of being dropped. */
  commit?: Promise<number>;
  /** The last descriptor written, so a commit can keep the hashes of chunks it did not touch. */
  desc: ZarrDesc | null;
  /** Chunk keys the brush has reached since the last commit. */
  touched: Set<string>;
  /** Non-zero voxels, kept up to date by the brush: counting 100M of them per stroke is a stall. */
  voxels: number;
}
const paintCaches = new Map<string, PaintCache>();

// Loads in flight, so concurrent strokes share ONE labelmap. A stroke arrives per pointermove and
// the caller does not await it (live-views.ts: `void paintStroke(...)`), so without this the first
// batches of a fast drag each build their own buffer, the last one to finish replaces the rest,
// and the stamps written into the others are thrown away - a gap in the stroke.
const paintCacheLoads = new Map<string, Promise<PaintCache | null>>();
// Bumped by invalidatePaintCache, so a load that was already in flight when the labelmap changed
// underneath does not install its now-stale bytes.
let paintGeneration = 0;

async function paintCache(live: LiveScene, segId: string, depth = 0): Promise<PaintCache | null> {
  const seg = live.nodes.get(segId); if (!seg?.zarr) return null;
  const existing = paintCaches.get(segId); if (existing) return existing;
  const inFlight = paintCacheLoads.get(segId); if (inFlight) return await inFlight;

  const generation = paintGeneration;
  const load = (async (): Promise<PaintCache | null> => {
    const lab = await fetchZarrVolumeNative(live.blobBase(), seg.zarr as ZarrDesc);
    if (generation !== paintGeneration) return null;   // invalidated while loading: these bytes are stale
    const labelmap = lab.data instanceof Uint8Array ? lab.data : Uint8Array.from(lab.data as ArrayLike<number>);
    const ijk = seg.ijkToRAS as number[];
    // Counted once here, then maintained by the brush. The alternative - rescanning on every
    // commit - is the same O(n) walk after every stroke instead of once per load.
    let voxels = 0;
    for (let i = 0; i < labelmap.length; i++) if (labelmap[i]) voxels++;
    const c: PaintCache = { labelmap, dims: seg.dims as [number, number, number], ijkToRAS: ijk, invIjk: invertRowMajor(ijk), spacing: spacingFromIjkToRAS(ijk), dirty: false, desc: seg.zarr as ZarrDesc, touched: new Set<string>(), voxels };
    paintCaches.set(segId, c);
    return c;
  })();
  paintCacheLoads.set(segId, load);
  let loaded: PaintCache | null;
  try { loaded = await load; } finally { paintCacheLoads.delete(segId); }
  // Stale rather than absent: load again instead of dropping the stroke the caller is mid-way through.
  if (!loaded && depth < 3 && live.nodes.get(segId)?.zarr) return await paintCache(live, segId, depth + 1);
  return loaded;
}
/** Drop the resident labelmap (call when the segmentation changes underneath, e.g. after a discrete effect). */
export function invalidatePaintCache(segId?: string) {
  paintGeneration++;
  emitPaint({ kind: "reset", segId });
  if (segId) { paintCaches.delete(segId); paintCacheLoads.delete(segId); }
  else { paintCaches.clear(); paintCacheLoads.clear(); }
}

export interface PaintParams { segment: number; radiusMm: number; mode: "add" | "remove"; sphere?: boolean; normal?: Vec3; }

/** Rasterize a brush swept along the stroke into the resident labelmap (in-place). Consecutive points are
 *  connected by interpolation (step <= half the radius) so a fast drag leaves a CONTINUOUS stroke, not gaps.
 *  Marks the cache dirty. */
export async function paintStroke(live: LiveScene, segId: string, points: Vec3[], params: PaintParams): Promise<void> {
  // The resident labelmap is looked up SYNCHRONOUSLY first. `paintCache` is async, and awaiting it
  // yields a microtask even on a hit - which would put the display's region event (below) in a
  // later task than the pointer event that caused it. Once the brush is warm, which is every stroke
  // after the first, the stamping and the upload happen in the pointermove's own task.
  const c = paintCaches.get(segId) ?? await paintCache(live, segId);
  if (!c) return;
  const [nx, ny, nz] = c.dims;
  const [sx, sy, sz] = c.spacing;
  const r = params.radiusMm, r2 = r * r;
  const val = params.mode === "add" ? params.segment : 0;
  const ri = Math.ceil(r / (sx || 1)), rj = Math.ceil(r / (sy || 1)), rk = Math.ceil(r / (sz || 1));
  const n = params.normal;
  const m = c.ijkToRAS;   // direction cosines: a voxel step (di,dj,dk) maps to a RAS offset via the 3x3 linear part
  // disk half-thickness along the normal = the RAS extent of the volume axis MOST aligned with the slice normal
  // (so a 2D brush is exactly one voxel thick in the volume plane parallel to the slice, whatever the axes are).
  let halfThick = 0;
  if (n) for (let a = 0; a < 3; a++) halfThick = Math.max(halfThick, Math.abs(m[a] * n[0] + m[4 + a] * n[1] + m[8 + a] * n[2]));
  halfThick *= 0.5;

  let loI = Infinity, loJ = Infinity, loK = Infinity, hiI = -Infinity, hiJ = -Infinity, hiK = -Infinity;
  const stamp = (p: Vec3) => {
    const ijk = applyRowMajor(c.invIjk, p);
    const ci = Math.round(ijk[0]), cj = Math.round(ijk[1]), ck = Math.round(ijk[2]);
    // the brush's extent, so the commit re-encodes only the chunks it could have reached
    if (ci - ri < loI) loI = ci - ri; if (ci + ri > hiI) hiI = ci + ri;
    if (cj - rj < loJ) loJ = cj - rj; if (cj + rj > hiJ) hiJ = cj + rj;
    if (ck - rk < loK) loK = ck - rk; if (ck + rk > hiK) hiK = ck + rk;
    for (let dk = -rk; dk <= rk; dk++) for (let dj = -rj; dj <= rj; dj++) for (let di = -ri; di <= ri; di++) {
      const i = ci + di, j = cj + dj, k = ck + dk;
      if (i < 0 || i >= nx || j < 0 || j >= ny || k < 0 || k >= nz) continue;
      const rx = m[0] * di + m[1] * dj + m[2] * dk;   // RAS offset of this voxel from the stamp centre
      const ry = m[4] * di + m[5] * dj + m[6] * dk;
      const rz = m[8] * di + m[9] * dj + m[10] * dk;
      if (rx * rx + ry * ry + rz * rz > r2) continue;                                        // sphere/disk radius (RAS mm)
      if (!params.sphere && n && Math.abs(rx * n[0] + ry * n[1] + rz * n[2]) > halfThick) continue;   // one-voxel-thick, in the slice plane
      const at = k * nx * ny + j * nx + i;
      const was = c.labelmap[at];
      if (was === val) continue;
      if (was === 0) c.voxels++; else if (val === 0) c.voxels--;
      c.labelmap[at] = val;
    }
  };

  const t = telemetry();
  const strokeDone = t.start("paint.stroke");
  const before = c.voxels;
  const stepMm = Math.max(0.5, Math.min(r, sx, sy, sz) * 0.5 || r * 0.5);   // dense enough to overlap adjacent stamps
  // The pointer's samples are treated as points ON the curve the hand drew, not as the curve
  // itself: joining them with chords turns a fast arc into a zigzag, and a fast arc is exactly
  // when frames get dropped. logic/stroke-path.ts does the resampling and keeps real corners.
  const path = smoothStroke(points, { stepMm });
  for (const p of path) stamp(p);
  // Enough to reconstruct what the hand did and what it cost: how many samples arrived against how
  // many the smoother needed (the dropped-frame rate), the brush in use, and the net voxel change -
  // `erased` is how much of this stroke took paint away, which is the correction signal.
  const delta = c.voxels - before;
  t.add("paint.voxels.net", delta);
  t.add("paint.samples", points.length);
  if (params.mode === "remove") t.add("paint.erased", -delta);
  strokeDone({ samples: points.length, stamps: path.length, mode: params.mode, radiusMm: r, sphere: !!params.sphere, delta });
  if (hiI >= loI) {
    for (const key of chunksForBox(c.dims, [loI, loJ, loK], [hiI, hiJ, hiK])) c.touched.add(key);
    // The display first, before any bookkeeping: this hands the changed box straight to the
    // renderer, which uploads and re-bakes just that box. Emitted synchronously, so with a warm
    // brush the voxels are on their way to the GPU in the pointer event's own task - well before
    // anything is deflated, hashed or stored.
    emitPaint({ kind: "region", segId, labelmap: c.labelmap, dims: c.dims, lo: [loI, loJ, loK], hi: [hiI, hiJ, hiK], voxels: c.voxels });
  }
  c.dirty = true;
}

/** Upload the resident labelmap and patch the segmentation (call on a throttle + at stroke end).
 *
 *  Commits for one segmentation are SERIALIZED but never dropped. They used to return early while
 *  another was encoding, which quietly lost the end of a stroke: the throttle fired mid-drag, the
 *  pointer came up while that encode was still running, and the stroke-end commit - the one meant
 *  to store everything - returned 0, and nothing ever re-ran it. Half the stroke was on screen and
 *  in the resident labelmap, and absent from storage. A request made while one is in flight now
 *  waits for it and re-checks, so the last word always reaches storage; several waiting at once
 *  collapse into one encode, because the first to run clears `dirty` and the rest find nothing. */
export function commitPaint(live: LiveScene, store: LocalBlobStore, segId: string): Promise<number> {
  const c = paintCaches.get(segId);
  if (!c) return Promise.resolve(0);
  if (!c.commit) return c.dirty ? (c.commit = encodeAndPatch(live, store, c, segId)) : Promise.resolve(0);
  const after = () => (c.dirty ? encodeAndPatch(live, store, c, segId) : Promise.resolve(c.voxels));
  const next = c.commit.then(after, after);
  c.commit = next.catch(() => 0);
  return next;
}

async function encodeAndPatch(live: LiveScene, store: LocalBlobStore, c: PaintCache, segId: string): Promise<number> {
  c.dirty = false;
  const t = telemetry();
  const commitDone = t.start("paint.commit");
  // Only the chunks the brush reached; the rest keep the hashes they already have, and their
  // blobs are already in the store. A full re-encode here is what made every stroke end in a
  // stall (311 ms on a 512x512x400 labelmap).
  const keys = [...c.touched];
  const incremental = c.desc && keys.length > 0 ? { keys, previous: c.desc } : undefined;
  const { desc, blobs } = await volumeToZarr(c.labelmap, c.dims, "|u1", incremental);
  // Only the chunks THIS commit encoded are cleared. The brush keeps painting during the encode
  // above, and clearing the whole set dropped whatever it touched in that window: those chunks
  // kept their old hashes, so the voxels were on screen and in memory but never stored.
  for (const key of keys) c.touched.delete(key);
  c.desc = desc;
  store.add(blobs);
  // Announced BEFORE the patch, so a display that followed the stroke recognizes this descriptor
  // as its own work and does not re-read the volume it just drew.
  emitPaint({ kind: "commit", segId, zarr: desc });
  live.write({ op: "patch", id: segId, path: "#/zarr", value: desc });
  let bytes = 0;
  for (const b of blobs.values()) bytes += b.byteLength;
  t.add("paint.commit.bytes", bytes);
  commitDone({ chunks: keys.length, bytes, voxels: c.voxels, incremental: !!incremental });
  return c.voxels;
}