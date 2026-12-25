// The `sl` scene as mrson nodes in a LiveScene.
//
// Everything a page script can read or change through `sl` is a field of a node here, and every
// change is a `live.write(op)`: the handles in sl.ts are thin wrappers over this file. The views
// are not known here at all. They are LiveScene's displayable managers (render/livescene.ts),
// which hear each write and redraw; so a change made by a handle, by a drag in a view, or by a
// peer goes down one path.
//
// No DOM and no GPU, so it runs under `deno test` (model.test.ts).
//
// What `sl` adds to the node vocabulary (mrson is an open model, so these are extra fields, not
// new types; a reader that does not know them ignores them):
//   volumeRenderingDisplay  preset, shift, opacity   the inputs the transferFunction is derived from
//   segmentation            opacity3D                opacity of the 3D rendering of the segments
//   segmentation.segments[] opacity, voxels          per-segment opacity; voxel count
//   interaction             leftDrag                 "scroll" | "zoom" | "pan": modal tools of a reading app
import type { LiveScene } from "../render/livescene.ts";
import type { MrsonNode } from "../render/mrson.ts";
import type { ZarrDesc } from "../render/zarr.ts";
import { type LocalBlobStore, showInSliceComposites, volumeNodes, volumeToZarr } from "../logic/ingest.ts";
import { CT_VR_PRESETS } from "../render/ct-vr-presets.ts";
import { volumeAABBFromIjkToRAS } from "../render/mat4.ts";

export type Vec3 = [number, number, number];
export type Tool = "scroll" | "windowLevel" | "zoom" | "pan";

/** The image arrays a load hands over (render/vendor/idc_tools CTVolume, or a page's own). */
export interface ImageData {
  vol: Int16Array | Float32Array;
  dims: Vec3;
  ijkToRAS: number[];
  win: number;
  lev: number;
  modality?: string;
}
/** A label volume on the image's grid (idc_tools SegLabelmap). Only layer 0 (`lab`) is used. */
export interface LabelData {
  lab: Uint8Array;
  extra?: Uint8Array[];
  colors: [number, number, number, number][];
  names: Record<number, string>;
}
export interface SegmentNode { labelValue: number; name: string; color: Vec3; visible: boolean; opacity: number; voxels: number }
export interface CameraPose { position: Vec3; focalPoint: Vec3; viewUp: Vec3; viewAngle: number }
export interface RenderingState { opacity: number; preset: string | null; shift: number; crop: boolean; cropBox: boolean }

export const ID = {
  camera: "sl-camera",
  crosshair: "sl-crosshair",
  interaction: "local-interaction",   // the id render/moduleserver/live-views.ts uses for its place mode
  rendering: "sl-volumeRendering",
  transferFunction: "sl-transferFunction",
  cropBox: "sl-cropBox",
  segmentation: "sl-segmentation",
} as const;

const LOCAL = { origin: { local: true } };
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** The transfer function a volumeRenderingDisplay's preset/shift/opacity (and, for the plain
 *  grayscale rendering, the image's window/level) come to. Pure: the node is rewritten from this
 *  whenever one of its inputs changes. */
export function transferFunction(input: { preset: string | null; shift: number; opacity: number; window: number; level: number; modality?: string }):
  { colorStops: { value: number; rgba: number[] }[]; scalarOpacity: { value: number; opacity: number }[] } {
  const p = input.preset ? CT_VR_PRESETS.find((x) => x.name === input.preset) : undefined;
  const s = input.shift, k = clamp01(input.opacity);
  if (p) {
    return {
      colorStops: p.colorTF.map(([v, r, g, b]) => ({ value: v + s, rgba: [r, g, b, 1] })),
      scalarOpacity: p.opacityTF.map(([v, a]) => ({ value: v + s, opacity: a * k })),
    };
  }
  // No preset: the window is the ramp. Kept translucent, so it reads as anatomical context around
  // the coloured segments instead of hiding them.
  const lo = input.level - input.window / 2 + s, hi = input.level + input.window / 2 + s;
  const at = (t: number) => lo + t * (hi - lo);
  const m = (input.modality ?? "CT").toUpperCase();
  if (m === "PET" || m === "PT") {   // hot metal; uptake reads opaque
    return {
      colorStops: [[0, 0, 0, 0], [1 / 3, 1, 0, 0], [2 / 3, 1, 1, 0], [1, 1, 1, 1]].map(([t, r, g, b]) => ({ value: at(t), rgba: [r, g, b, 1] })),
      scalarOpacity: [{ value: at(0.25), opacity: 0 }, { value: at(1), opacity: 0.9 * k }],
    };
  }
  // Grayscale, opacity weighted to the bright (bone) end: ((t - 0.42) / 0.58)^2, capped at 0.42.
  const FOOT = 0.42, CAP = 0.42, top = FOOT + 0.58 * Math.sqrt(CAP);
  const ts = [FOOT, FOOT + (top - FOOT) * 0.25, FOOT + (top - FOOT) * 0.5, FOOT + (top - FOOT) * 0.75, top, 1];
  return {
    colorStops: [{ value: lo, rgba: [0, 0, 0, 1] }, { value: hi, rgba: [1, 1, 1, 1] }],
    scalarOpacity: ts.map((t) => ({ value: at(t), opacity: Math.min(CAP, ((t - FOOT) / 0.58) ** 2) * k })),
  };
}

const hue = (i: number): Vec3 => {
  const h = (i * 0.61803398875) % 1, f = (n: number) => { const t = (n + h * 6) % 6; return 0.9 - 0.7 * Math.max(0, Math.min(t, 4 - t, 1)); };
  return [f(5), f(3), f(1)];
};

/** The segment entries of a label volume: one pass for the voxel counts. A segment that fills
 *  nearly the whole grid carries no shape and starts hidden; one that covers most of it would
 *  hide the rest and starts translucent. */
export function segmentsOf(seg: LabelData): SegmentNode[] {
  const counts = new Uint32Array(256);
  const lab = seg.lab;
  for (let i = 0; i < lab.length; i++) counts[lab[i]]++;
  const total = lab.length || 1;
  const out: SegmentNode[] = [];
  for (const [num, r, g, b] of seg.colors) {
    if (num <= 0 || num > 255) continue;
    const n = counts[num];
    const color: Vec3 = r === 0 && g === 0 && b === 0 ? hue(out.length) : [r, g, b];
    const opacity = n > total * 0.98 ? 0 : n > total * 0.5 ? 0.35 : 1;
    out.push({ labelValue: num, name: seg.names[num] ?? `Segment ${num}`, color, visible: opacity > 0, opacity, voxels: n });
  }
  return out;
}

function sampleRange(v: ArrayLike<number>): [number, number] {
  let lo = Infinity, hi = -Infinity;
  const stride = Math.max(1, Math.floor(v.length / 200_000));
  for (let i = 0; i < v.length; i += stride) { const x = v[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
  return [lo, hi];
}

export class SceneModel {
  private imageId: string | null = null;
  private displayId: string | null = null;
  private blobs: string[] = [];   // the chunks of what is loaded now, forgotten at the next load

  constructor(readonly live: LiveScene, readonly store: LocalBlobStore) {}

  // ---- plumbing ------------------------------------------------------------------------------
  private get(id: string | null): MrsonNode | undefined { return id ? this.live.nodes.get(id) : undefined; }
  private put(node: MrsonNode): void { this.live.write({ op: "put", id: node.id, node }); }
  private patch(id: string, path: string, value: unknown): void { this.live.write({ op: "patch", id, path, value }); }
  private del(id: string | null): void { if (id && this.live.nodes.has(id)) this.live.write({ op: "del", id }); }

  get image(): MrsonNode | undefined { return this.get(this.imageId); }
  get display(): MrsonNode | undefined { return this.get(this.displayId); }
  get renderingNode(): MrsonNode | undefined { return this.get(ID.rendering); }
  get segmentationNode(): MrsonNode | undefined { return this.get(ID.segmentation); }
  get loaded(): boolean { return !!this.image; }

  // ---- view state: there from the start, so an interactor always has a node to write to -------
  ensureViewState(): void {
    if (!this.get(ID.camera)) {
      this.put({ type: "camera", id: ID.camera, name: "Camera", position: [0, 500, 0], focalPoint: [0, 0, 0], viewUp: [0, 0, 1], viewAngle: 30, source: { mrmlClass: "vtkMRMLCameraNode" }, ...LOCAL });
    }
    if (!this.get(ID.crosshair)) this.hideCrosshair();
    if (!this.get(ID.interaction)) {
      this.put({ type: "interaction", id: ID.interaction, name: "Interaction", mode: "viewTransform", leftDrag: "scroll", placeNodeId: "", markupType: "", placeModePersistence: false, source: { mrmlClass: "vtkMRMLInteractionNode" }, ...LOCAL });
    }
  }
  /** A crosshair that is on but has no position draws nothing until the first jump gives it one. */
  hideCrosshair(): void {
    this.put({ type: "crosshair", id: ID.crosshair, name: "Crosshair", mode: 1, thickness: 1, source: { mrmlClass: "vtkMRMLCrosshairNode" }, ...LOCAL });
  }
  showCrosshair(ras: Vec3): void { this.patch(ID.crosshair, "#/crosshairRAS", [...ras]); }

  get tool(): Tool {
    const n = this.get(ID.interaction);
    if (n?.leftDrag === "zoom" || n?.leftDrag === "pan") return n.leftDrag;
    return n?.mode === "adjustWindowLevel" ? "windowLevel" : "scroll";
  }
  set tool(t: Tool) {
    this.patch(ID.interaction, "#/mode", t === "windowLevel" ? "adjustWindowLevel" : "viewTransform");
    this.patch(ID.interaction, "#/leftDrag", t === "zoom" || t === "pan" ? t : "scroll");
  }

  // ---- data ----------------------------------------------------------------------------------
  /** Replace what is loaded. The voxels are chunked and hashed first; the scene then goes from the
   *  old data to the new in one synchronous run of writes. */
  async setData(ct: ImageData, seg: LabelData | undefined, meta: { name?: string; info?: Record<string, string> } = {}): Promise<void> {
    const dtype = ct.vol instanceof Float32Array ? "<f4" : "<i2";
    const name = meta.name ?? "Volume";
    const built = await volumeNodes(
      { data: ct.vol, dims: ct.dims, dtype, ijkToRAS: ct.ijkToRAS, name, meta: { modality: ct.modality ?? "CT", scalarRange: sampleRange(ct.vol), info: meta.info ?? {} } },
      { name },
    );
    const segments = seg ? segmentsOf(seg) : [];
    const segZarr = seg && segments.length ? await volumeToZarr(seg.lab, ct.dims, "|u1") : null;

    const old = this.blobs;
    this.clear();
    this.store.add(built.blobs);
    if (segZarr) this.store.add(segZarr.blobs);
    this.blobs = [...built.blobs.keys(), ...(segZarr ? segZarr.blobs.keys() : [])];
    this.store.remove(old.filter((h) => !this.blobs.includes(h)));

    const win = Math.max(1e-6, ct.win), lev = ct.lev;
    for (const n of built.nodes) {
      if (n.type === "scalarVolumeDisplay") { n.window = win; n.level = lev; n.autoWindowLevel = false; }
      this.put(n);
    }
    this.imageId = built.imageId;
    this.displayId = built.displayId;

    const [lo, hi] = this.bounds;
    const state = { preset: null, shift: 0, opacity: 1 };
    this.put({ type: "transferFunction", id: ID.transferFunction, name: "Rendering transfer function", ...transferFunction({ ...state, window: win, level: lev, modality: ct.modality }), refs: {}, source: { mrmlClass: "vtkMRMLVolumePropertyNode" }, ...LOCAL });
    this.put({
      type: "markup", id: ID.cropBox, name: "Crop box", markupType: "roi", controlPoints: [], visible: false, color: [1, 0.85, 0.25, 1],
      center: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], size: [(hi[0] - lo[0]) * 0.7, (hi[1] - lo[1]) * 0.7, (hi[2] - lo[2]) * 0.7],
      refs: {}, source: { mrmlClass: "vtkMRMLMarkupsROINode" }, ...LOCAL,
    });
    this.put({
      type: "volumeRenderingDisplay", id: ID.rendering, name: "Volume rendering", visible: true, cropEnabled: false, ...state,
      refs: { volume: [built.imageId], roi: [ID.cropBox], transferFunction: [ID.transferFunction] }, source: { mrmlClass: "vtkMRMLGPURayCastVolumeRenderingDisplayNode" }, ...LOCAL,
    });
    showInSliceComposites(this.live, built.imageId, "background");
    if (segZarr) {
      this.put({
        type: "segmentation", id: ID.segmentation, name: "Segmentation", frame: "RAS", dims: [...ct.dims], ijkToRAS: [...ct.ijkToRAS], zarr: segZarr.desc as ZarrDesc,
        segments, visible: true, visible3D: true, opacity: 1, opacity3D: 1, fill2D: { visible: true, opacity: 0.5 }, outline2D: { visible: false, opacity: 1 },
        refs: { source: [built.imageId] }, source: { mrmlClass: "vtkMRMLSegmentationNode" }, ...LOCAL,
      } as unknown as MrsonNode);
    }
    this.resetCamera();
    this.hideCrosshair();
  }

  /** Remove the loaded data's nodes. View state (camera, crosshair, tool) and the composites stay. */
  clear(): void {
    for (const id of [ID.segmentation, ID.rendering, ID.transferFunction, ID.cropBox, this.imageId, this.displayId]) this.del(id);
    this.imageId = this.displayId = null;
  }

  // ---- the image -----------------------------------------------------------------------------
  get dims(): Vec3 { return [...(this.image!.dims as Vec3)]; }
  get ijkToRAS(): number[] { return [...(this.image!.ijkToRAS as number[])]; }
  get bounds(): [Vec3, Vec3] { const [lo, hi] = volumeAABBFromIjkToRAS(this.image!.ijkToRAS as number[], this.image!.dims as Vec3); return [[...lo] as Vec3, [...hi] as Vec3]; }
  get center(): Vec3 { const [lo, hi] = this.bounds; return [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2]; }
  get radius(): number { const [lo, hi] = this.bounds; return Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2; }
  private get provenance(): { modality?: string; scalarRange?: [number, number]; info?: Record<string, string> } { return (this.image?.origin ?? {}) as never; }
  get modality(): string { return this.provenance.modality ?? "CT"; }
  get range(): [number, number] { const r = this.provenance.scalarRange ?? [0, 1]; return [r[0], r[1]]; }
  get info(): Record<string, string> { return { ...(this.provenance.info ?? {}) }; }

  get window(): number { return (this.display?.window as number) ?? 1; }
  get level(): number { return (this.display?.level as number) ?? 0; }
  setWindowLevel(window: number, level: number): void {
    const id = this.displayId!;
    const w = Math.max(1e-6, window);
    if (w !== this.window) this.patch(id, "#/window", w);
    if (level !== this.level) this.patch(id, "#/level", level);
    if (this.display?.autoWindowLevel) this.patch(id, "#/autoWindowLevel", false);
    this.syncTransferFunction();
  }

  // ---- its 3D rendering ----------------------------------------------------------------------
  get rendering(): RenderingState {
    const n = this.renderingNode, roi = this.get(ID.cropBox);
    return {
      opacity: (n?.opacity as number) ?? 1, preset: (n?.preset as string | null) ?? null, shift: (n?.shift as number) ?? 0,
      crop: !!n?.cropEnabled, cropBox: !!roi && roi.visible !== false,
    };
  }
  setRendering(change: Partial<RenderingState>): void {
    const now = this.rendering;
    if (change.preset !== undefined && change.preset !== now.preset) this.patch(ID.rendering, "#/preset", change.preset);
    if (change.shift !== undefined && change.shift !== now.shift) this.patch(ID.rendering, "#/shift", change.shift);
    if (change.opacity !== undefined && change.opacity !== now.opacity) {
      this.patch(ID.rendering, "#/opacity", change.opacity);
      if ((change.opacity > 0) !== !!this.renderingNode?.visible) this.patch(ID.rendering, "#/visible", change.opacity > 0);
    }
    if (change.crop !== undefined && change.crop !== now.crop) this.patch(ID.rendering, "#/cropEnabled", change.crop);
    if (change.cropBox !== undefined && change.cropBox !== now.cropBox) this.patch(ID.cropBox, "#/visible", change.cropBox);
    this.syncTransferFunction();
  }
  /** Rewrite the transferFunction node if what it is derived from has moved. */
  private syncTransferFunction(): void {
    const tf = this.get(ID.transferFunction);
    if (!tf || !this.renderingNode) return;
    const r = this.rendering;
    const want = transferFunction({ preset: r.preset, shift: r.shift, opacity: r.opacity, window: this.window, level: this.level, modality: this.modality });
    if (JSON.stringify(want.colorStops) === JSON.stringify(tf.colorStops) && JSON.stringify(want.scalarOpacity) === JSON.stringify(tf.scalarOpacity)) return;
    this.put({ ...tf, ...want });
  }

  // ---- the segmentation ----------------------------------------------------------------------
  get segments(): SegmentNode[] { return ((this.segmentationNode?.segments as SegmentNode[] | undefined) ?? []); }
  /** Set the opacity (and with it the visibility) of some segments in one write. */
  setSegmentOpacities(entries: [number, number][]): void {
    if (!this.segmentationNode) return;
    const want = new Map(entries);
    let changed = false;
    const next = this.segments.map((s) => {
      const o = want.get(s.labelValue);
      if (o === undefined || (o === s.opacity && (o > 0) === s.visible)) return s;
      changed = true;
      return { ...s, opacity: clamp01(o), visible: o > 0 };
    });
    if (changed) this.patch(ID.segmentation, "#/segments", next);
  }
  get segmentation(): { opacity: number; fill: number; outline: boolean } {
    const n = this.segmentationNode;
    const fill = n?.fill2D as { visible?: boolean; opacity?: number } | undefined, line = n?.outline2D as { visible?: boolean } | undefined;
    return { opacity: n ? ((n.opacity3D as number) ?? 1) : 1, fill: n ? (fill?.opacity ?? 0.5) : 0, outline: !!n && line?.visible === true && fill?.visible === false };
  }
  setSegmentation(change: { opacity?: number; fill?: number; outline?: boolean }): void {
    const n = this.segmentationNode;
    if (!n) return;
    const now = this.segmentation;
    if (change.opacity !== undefined && change.opacity !== now.opacity) this.patch(ID.segmentation, "#/opacity3D", change.opacity);
    if (change.fill !== undefined && change.fill !== now.fill) this.patch(ID.segmentation, "#/fill2D/opacity", change.fill);
    if (change.outline !== undefined && change.outline !== now.outline) {
      // Filled regions or their outlines: one or the other, as the page asked.
      this.patch(ID.segmentation, "#/fill2D/visible", !change.outline);
      this.patch(ID.segmentation, "#/outline2D/visible", change.outline);
    }
  }

  // ---- camera and focus ----------------------------------------------------------------------
  get camera(): CameraPose {
    const n = this.get(ID.camera);
    return {
      position: [...((n?.position as Vec3) ?? [0, 500, 0])] as Vec3, focalPoint: [...((n?.focalPoint as Vec3) ?? [0, 0, 0])] as Vec3,
      viewUp: [...((n?.viewUp as Vec3) ?? [0, 0, 1])] as Vec3, viewAngle: (n?.viewAngle as number) ?? 30,
    };
  }
  setCamera(change: Partial<CameraPose>): void {
    const now = this.camera;
    for (const k of ["position", "focalPoint", "viewUp"] as const) if (change[k] && change[k]!.some((x, i) => x !== now[k][i])) this.patch(ID.camera, "#/" + k, [...change[k]!]);
    if (change.viewAngle !== undefined && change.viewAngle !== now.viewAngle) this.patch(ID.camera, "#/viewAngle", change.viewAngle);
  }
  /** Look at the whole image from the front (anterior), up = superior: Slicer's default direction,
   *  at a distance that frames the volume. */
  resetCamera(): void {
    if (!this.image) return;
    const c = this.center, r = this.radius;
    this.setCamera({ position: [c[0], c[1] + r * 2.6, c[2]], focalPoint: c, viewUp: [0, 0, 1], viewAngle: 30 });
  }

  /** The point the slice views pass through: each slice view node gives the coordinate along its
   *  normal; an axis no view covers comes from the crosshair, else the image centre. */
  get focus(): Vec3 {
    const p: Vec3 = this.image ? this.center : [0, 0, 0];
    const ch = this.get(ID.crosshair)?.crosshairRAS as Vec3 | undefined;
    if (Array.isArray(ch)) { p[0] = ch[0]; p[1] = ch[1]; p[2] = ch[2]; }
    for (const n of this.live.nodes.values()) {
      const m = n.sliceToRAS as number[] | undefined;
      if (n.type !== "view" || n.kind !== "slice" || !m || m.length < 16) continue;
      const nrm: Vec3 = [m[2], m[6], m[10]], len = Math.hypot(nrm[0], nrm[1], nrm[2]) || 1;
      const along = (m[3] * nrm[0] + m[7] * nrm[1] + m[11] * nrm[2]) / len;
      for (let a = 0; a < 3; a++) if (Math.abs(nrm[a] / len) > 0.999) p[a] = along / (nrm[a] / len);
    }
    return p;
  }
}
