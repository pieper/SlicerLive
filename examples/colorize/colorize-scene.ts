// Scene for the colorize-volume demo: a scalar volume plus its label volume — the NLST CT with
// its TotalSegmentator segmentation, or anything prep_nrrd.py wrote (a MorphoDepot micro-CT and
// its .seg.nrrd) — rendered as a single ColorizeField (RGBA composed per sample in the shader, so
// segment opacities stay live) with an ROI crop widget and a SliceRenderer for the 2D views.
//
// Everything dataset-specific comes from the manifest (colorize.json): geometry, palette, groups,
// which volume-rendering presets apply and the range they span. The NLST manifest predates the
// optional fields and gets the CT defaults.

import type { Gpu } from "../../render/device.ts";
import { SceneRenderer } from "../../render/scene-renderer.ts";
import { SliceRenderer } from "../../render/slice-renderer.ts";
import { ColorizeField } from "../../render/colorize-field.ts";
import { fetchZarrVolume, type ZarrDesc } from "../../render/zarr.ts";
import { createRoiWidget, type RoiWidget } from "../../render/demos/roi-widget.ts";
import { lutFromTransferFunctions } from "../../render/scene-volume.ts";
import type { Vec3 } from "../../render/mat4.ts";
import { CT_PRESETS, CT_PRESET_NAMES } from "./ct-presets.ts";
import { VP_PRESETS, fetchVP, lutFromVP } from "../../render/vp-preset.ts";

export interface SegmentInfo { num: number; name: string; color: [number, number, number] }
export interface GroupInfo { name: string; segments: number[]; opacity?: number }
export interface Manifest {
  source: Record<string, string>;
  ijkToRAS: number[];
  clim: [number, number];
  ct: ZarrDesc;
  labels: ZarrDesc;
  segments: { num: number; name: string; color: number[] }[];
  groups: GroupInfo[];
  // ---- optional; written by prep_nrrd.py. Absent from the NLST manifest, whose page texts,
  // CT presets and group defaults are then the built-in ones.
  title?: string;
  subtitle?: string;
  credits?: { label: string; url?: string }[];
  /** Observed scalar range; the "vp" presets are stretched onto it. */
  range?: [number, number];
  /** "ct": Slicer's HU presets (the default). "vp": SlicerMorph presets fetched from GitHub. */
  presets?: { family: "ct" | "vp"; names?: string[]; default?: string };
  /** Window/level for the slice views (vp family; the ct presets carry their own). */
  windowLevel?: [number, number];
  /** Distance over which a slider's opacity applies — see OPACITY_UNIT_MM. */
  opacityUnitMm?: number;
  /** Starting opacity of the unlabelled body once the scalars land (default 0.12, tuned to the
   *  CT presets' flat-1.0 soft-tissue ramp; the softer vp presets want ~0.5 to show a body). */
  contextOpacity?: number;
  /** Side of the specimen the 3D camera starts on. */
  view?: "anterior" | "posterior" | "left" | "right" | "superior" | "inferior";
}
/** `bytes` is CUMULATIVE for the named stream, against `total`. fetchZarrVolume's own callback
 *  reports a per-chunk DELTA, so the running sum is kept here — one place, rather than in every
 *  consumer that wants a percentage. */
export interface LoadProgress { bytes: number; total: number; what: "ct" | "labels"; done?: boolean }

export interface ColorizeScene {
  scene: SceneRenderer;
  slice: SliceRenderer;
  field: ColorizeField;
  manifest: Manifest;
  segments: SegmentInfo[];
  groups: GroupInfo[];
  /** Names setPreset accepts, in menu order. */
  presetNames: string[];
  center: Vec3;
  radius: number;
  dims: Vec3;
  roi: RoiWidget;
  presetName(): string;
  setPreset(name: string): void;
  /** Opacity for a whole group (0..1) — what the popup sliders drive. */
  groupOpacity(group: string): number;
  setGroupOpacity(group: string, o: number): void;
  /** Resolves when the CT has landed and the view has switched from flat surfaces to full
   *  colorize rendering. The labels render immediately; this is the rest. */
  ctReady: Promise<void>;
  ctLoaded(): boolean;
  /** Opacity of the unlabelled body rendered by the CT transfer function. */
  contextOpacity(): number;
  setContextOpacity(o: number): void;
  /** Segment number at a voxel (0 outside / unlabelled). The label array is kept CPU-side so
   *  a pick can name the structure without a GPU readback. */
  labelValue(i: number, j: number, k: number): number;
  cropEnabled(): boolean;
  roiVisible(): boolean;
  setCropEnabled(on: boolean): void;
  setRoiVisible(on: boolean): void;
}

// Starting opacity per group. Everything at 1.0 is the honest default but a poor first view:
// the rib cage and lungs are outermost and fully opaque, so they hide every organ behind them
// and the demo opens on a wall of ribs. Fading the enclosing structures puts the organs on
// screen immediately; the sliders then take you either way.
export const GROUP_DEFAULT_OPACITY: Record<string, number> = {
  Organs: 0.9, Heart: 0.9, Vessels: 0.9, Intestines: 0.55, Vertebrae: 0.8,
  Lungs: 0.05, Ribs: 0.55, "Other bone": 0.5, Muscle: 0.05,
};

// A slider value is opacity per CENTIMETRE of tissue, not per voxel. With the unit distance at
// the voxel size (0.57 mm) a ray crossing 15 cm of lung takes ~265 samples, so even a slider at
// 0.02 accumulates to fully opaque and the whole top of the range does nothing visible. At 10 mm
// the number means roughly what someone dragging the slider expects it to. That is ~1/35 of the
// NLST scan's longest side; prep_nrrd.py writes the same fraction of ITS specimen into the
// manifest (opacityUnitMm), so a 19 mm mouse embryo gets ~0.5 mm and the sliders feel the same.
const OPACITY_UNIT_MM = 10;

/** One baked transfer function: what setPreset hands to the field and the slice renderer. */
export interface PresetBake {
  lut: Uint8Array;
  clim: [number, number];
  shade: [number, number, number, number];
  windowLevel: [number, number];
}

/** Slicer's CT presets over `clim`. The presets span the full HU range; the LUT domain is
 *  clamped to what the scan actually holds so all 256 entries land on real values instead of
 *  being spent on empty tails. */
export function presetLUT(name: string, clim: [number, number] = [-1000, 1600]): PresetBake {
  const p = CT_PRESETS[name] ?? CT_PRESETS["CT-Soft-Tissue"];
  return { lut: lutFromTransferFunctions(p.color, p.opacity, clim), clim, shade: p.shade, windowLevel: p.windowLevel };
}

interface PresetSet { names: string[]; initial: string; bake: (name: string) => PresetBake }

/** The preset family the manifest asks for. "ct" (the default, and the NLST demo): Slicer's HU
 *  presets. "vp": Murat Maga's SlicerMorph presets, fetched from GitHub and stretched onto the
 *  volume's observed range — MorphoDepot micro-CT is not in Hounsfield units, so a HU preset
 *  would be all-or-nothing on it. */
async function loadPresets(manifest: Manifest): Promise<PresetSet> {
  const family = manifest.presets?.family ?? "ct";
  const wanted = manifest.presets?.default;
  if (family === "ct") {
    const clim = manifest.clim ?? [-1000, 1600];
    const names = (manifest.presets?.names ?? CT_PRESET_NAMES).filter((n) => CT_PRESETS[n]);
    const initial = wanted && names.includes(wanted) ? wanted
      : names.includes("CT-Soft-Tissue") ? "CT-Soft-Tissue" : names[0];
    return { names, initial, bake: (n) => presetLUT(n, clim) };
  }
  const range = manifest.range ?? manifest.clim;
  const windowLevel = manifest.windowLevel ?? [range[1] - range[0], (range[0] + range[1]) / 2];
  const want = manifest.presets?.names ?? Object.keys(VP_PRESETS);
  const baked = new Map<string, PresetBake>();
  await Promise.all(want.map(async (n) => {
    try {
      baked.set(n, { ...lutFromVP(await fetchVP(n), range), windowLevel });
    } catch (e) {
      console.warn(`[colorize] preset ${n} unavailable:`, e);
    }
  }));
  const names = want.filter((n) => baked.has(n));
  if (!names.length) throw new Error("no volume-rendering presets could be loaded");
  const initial = wanted && baked.has(wanted) ? wanted : names[0];
  return { names, initial, bake: (n) => baked.get(n) ?? baked.get(names[0])! };
}

export async function buildColorizeScene(
  gpu: Gpu,
  base: string,
  format?: GPUTextureFormat,
  onProgress?: (p: LoadProgress) => void,
  given?: Manifest,             // already fetched by the page (for its header texts)
): Promise<ColorizeScene> {
  const manifest = given ?? await (await fetch(base + "colorize.json")).json() as Manifest;
  const blobBase = base + "blobs/";
  const presetsP = loadPresets(manifest);      // tiny GitHub fetches, overlapped with the labels

  // LABELS FIRST. They are ~0.6 MB against the CT's ~61 MB, so the segmentation can be on
  // screen as flat coloured surfaces about a second in, while the CT streams behind it.
  const ctTotal = manifest.ct.bytes ?? 0, labTotal = manifest.labels.bytes ?? 0;
  let labGot = 0;
  const labZ = await fetchZarrVolume(blobBase, manifest.labels, (n) => {
    labGot += n;
    onProgress?.({ bytes: labGot, total: labTotal, what: "labels" });
  });
  onProgress?.({ bytes: Math.max(labGot, labTotal), total: labTotal, what: "labels", done: true });

  const [nz, ny, nx] = manifest.ct.shape;
  const dims: Vec3 = [nx, ny, nz];
  const presets = await presetsP;
  let preset = presets.initial;
  const p0 = presets.bake(preset);

  const field = new ColorizeField(
    gpu.device, null, labZ.data, dims, p0.lut,
    // Until the CT lands: no context (there are no scalars yet) and no brightness modulation,
    // which renders the labels as flat coloured surfaces. Both are turned up in ctReady below.
    //
    // The unlabelled body then settles at a LOW opacity. Several CT presets (CT-Soft-Tissue above
    // all) are fully opaque from -160 HU up, so at contextOpacity 1 the skin becomes a solid shell
    // that hides every coloured organ behind it — the demo looks broken.
    {
      clim: p0.clim, ijkToRAS: manifest.ijkToRAS, shade: p0.shade, contextOpacity: 0, ctModulation: 0,
      opacityUnitDistance: manifest.opacityUnitMm ?? OPACITY_UNIT_MM,
    },
  );

  const segments: SegmentInfo[] = manifest.segments.map((s) => ({
    num: s.num, name: s.name, color: [s.color[0] / 255, s.color[1] / 255, s.color[2] / 255],
  }));
  for (const s of segments) field.setSegmentColor(s.num, s.color);

  let onCtArrived: (() => void) | null = null;
  const ctReady = new Promise<void>((res) => { onCtArrived = res; });
  // Deliberately NOT awaited: the caller gets a usable scene now and the CT fills in.
  let ctGot = 0;
  const ctFetch = fetchZarrVolume(blobBase, manifest.ct, (n) => {
    ctGot += n;
    onProgress?.({ bytes: ctGot, total: ctTotal, what: "ct" });
  })
    .then((ctZ) => {
      field.setCT(ctZ.data);
      field.setCtModulation(0.55);
      field.setContextOpacity(manifest.contextOpacity ?? 0.12);
      // The field only changed its CPU-side copy; nothing in the render loop re-uploads the
      // material uniforms, so without this the body stays at the opacity-0 it loaded with until
      // the first slider or preset change.
      scene.syncUniforms();
      onProgress?.({ bytes: Math.max(ctGot, ctTotal), total: ctTotal, what: "ct", done: true });
      onCtArrived?.();
    });
  void ctFetch;

  const scene = new SceneRenderer(gpu, format);
  const [lo, hi] = field.aabb();
  let roi: RoiWidget = createRoiWidget(lo, hi, { coverage: 0.45 });
  let cropOn = false, roiOn = false;
  const rebuild = () => {
    scene.build(roiOn ? [field, roi.box, roi.handles] : [field]);
    scene.setBackground(0.05, 0.06, 0.09);
    if (cropOn) scene.setClipBox(roi.lo(), roi.hi()); else scene.clearClip();
  };
  rebuild();

  const slice = new SliceRenderer(gpu, format);
  const applySlice = () => {
    slice.setVolume(field.patientToTexture(), lo, hi);
    slice.setTextures(field.volumeTexture());
    // Segmentation over the CT in the slice views, coloured from the SAME palette as the 3D
    // view — so a group slider fades the organ in all four panes at once.
    slice.setLabelOverlay(field.labelTexture(), field.paletteTexture());
    const wl = presets.bake(preset).windowLevel;
    slice.setWindowLevel(wl[0], wl[1]);
    slice.setOverlayOpacity(0.45);
  };

  // group -> segment numbers actually present, and the current opacity per group. The NLST
  // table only applies to the NLST manifest (no `title`); other datasets say so per group.
  const groups = manifest.groups.filter((g) => g.segments.length);
  const gop = new Map<string, number>(
    groups.map((g) => [g.name, g.opacity ?? (manifest.title ? 1 : GROUP_DEFAULT_OPACITY[g.name] ?? 1)]),
  );
  for (const g of groups) {
    const o = gop.get(g.name)!;
    for (const n of g.segments) field.setSegmentOpacity(n, o);
  }
  field.flushPalette();

  const labData = labZ.data;   // Float32Array of label numbers (see fetchZarrVolume)
  const out: ColorizeScene = {
    scene, slice, field, manifest, segments, groups,
    presetNames: presets.names,
    dims,
    labelValue(i, j, k) {
      if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return 0;
      return labData[(k * ny + j) * nx + i];
    },
    center: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2],
    radius: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2,
    roi,
    presetName: () => preset,
    setPreset(name: string) {
      if (!presets.names.includes(name)) return;
      preset = name;
      const r = presets.bake(name);
      field.setCtLUT(r.lut);
      field.setClim(r.clim[0], r.clim[1]);
      field.setShade(r.shade);
      scene.syncUniforms();
      applySlice();
    },
    groupOpacity: (g) => gop.get(g) ?? 1,
    setGroupOpacity(g, o) {
      const grp = groups.find((x) => x.name === g);
      if (!grp) return;
      gop.set(g, o);
      for (const n of grp.segments) field.setSegmentOpacity(n, o);
      field.flushPalette();          // one 1 KB texture write, cheap per slider tick
    },
    ctReady, ctLoaded: () => field.ctLoaded,
    contextOpacity: () => field.getContextOpacity(),
    setContextOpacity(o) { field.setContextOpacity(o); scene.syncUniforms(); },
    cropEnabled: () => cropOn,
    roiVisible: () => roiOn,
    setCropEnabled(on) { cropOn = on; if (on) scene.setClipBox(roi.lo(), roi.hi()); else scene.clearClip(); },
    setRoiVisible(on) { roiOn = on; rebuild(); },
  };
  applySlice();
  return out;
}
