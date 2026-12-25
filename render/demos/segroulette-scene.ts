// SlicerLive SEGRoulette scene: build from a random IDC series (CT/MR/PET source +
// DICOM SEG) loaded client-side by idc_tools. The source volume renders as a subtle
// grayscale VR for context; the segmentation renders with the SegmentField `iso`
// band-shell (the step-derived isosurface of a Gaussian-smoothed presence field) —
// the WebGPU-native replacement for the vtk.js surface models. The MPR planes show
// windowed grayscale + a colored segmentation overlay.
//
// Three independent, toggleable things share one rebuild(): the background modality VR,
// the segmentation (with per-segment visibility), and a volume-only ROI crop box that
// crops the VR but NOT the segmentation (the seg fields are marked clippable:false).
import type { Gpu } from "../device.ts";
import { SceneRenderer } from "../scene-renderer.ts";
import { SliceRenderer } from "../slice-renderer.ts";
import { ImageField, type Field } from "../fields.ts";
import { bakeColorizeRGBA } from "../bake.ts";
import { createRoiWidget, type RoiWidget } from "./roi-widget.ts";
import { EditableSegmentation } from "../../algorithms/editable-segmentation.ts";
import { labelmapHasInternalBoundary, resampleToFit } from "../../algorithms/geom.ts";
import { SegmentationLogic } from "../../logic/segmentation-logic.ts";
import type { ProgressFn } from "../progress.ts";

// The 3D segmentation is ONE field for every segment (algorithms/ + logic/): the whole labelmap →
// SegmentationLogic's label renderer (Slicer #9570 per-segment surfaces: each segment a closed surface
// of its own colour + opacity, walls where segments touch, one-voxel structures kept). Replaces the old hack (per-segment iso fields
// ≤12 segments, else an ugly colorized RGBA volume): one binding, any number of segments, one field
// to ray-march. The JFA bake is capped to SDF_MAX_DIM per axis (the labelmap is downsampled for the
// 3D SDF only; the 2D slice overlay stays full-res) so large IDC volumes don't blow GPU memory.
const SDF_MAX_DIM = 256;
// Gaussian σ (voxels) for the 2D slice-overlay colorize bake. MUST stay 0 — see the bake site.
const SLICE_OVERLAY_SIGMA = 0;
import { applyMat4, invert, spacingFromIjkToRAS, transpose4, type Vec3 } from "../mat4.ts";
import type { CTVolume, SegLabelmap } from "../vendor/idc_tools/types.js";

/** Modality-appropriate volume-render transfer function: grayscale with a bone-weighted opacity
 *  ramp for CT/MR, hot-metal (black→red→orange→yellow→white) for PET. Kept translucent so it reads
 *  as anatomical CONTEXT behind the colored segmentation — it's an independent, toggleable layer. */
function modalityLUT(modality: string | undefined, maxAlpha = 0.42): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  const m = (modality ?? "CT").toUpperCase();
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let r: number, g: number, b: number, a: number;
    if (m === "PET" || m === "PT") {
      r = Math.min(1, t * 3);
      g = Math.min(1, Math.max(0, t * 3 - 1));
      b = Math.min(1, Math.max(0, t * 3 - 2));
      a = Math.max(0, (t - 0.25) / 0.75) * 0.9;            // hot uptake reads opaque
    } else {
      r = g = b = t;                                        // grayscale
      let aa = Math.max(0, (t - 0.42) / 0.58); aa *= aa;    // emphasize the high (bone) end
      a = Math.min(maxAlpha, aa);
    }
    lut[i * 4] = Math.round(r * 255); lut[i * 4 + 1] = Math.round(g * 255); lut[i * 4 + 2] = Math.round(b * 255); lut[i * 4 + 3] = Math.round(a * 255);
  }
  return lut;
}

/** Fallback segment colour: golden-angle hues, so consecutive indices stay far apart. Used only
 *  when the SEG's RecommendedDisplayCIELabValue is black, which is legal but unrenderable. */
function hueColor(i: number): [number, number, number] {
  const h = (i * 0.618033988749895) % 1, s = 0.62, v = 0.95;
  const k = (n: number) => { const x = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(1, Math.min(x, 4 - x))); };
  return [k(5), k(3), k(1)];
}


export interface SegrouletteScene {
  scene: SceneRenderer;
  slice: SliceRenderer;
  center: Vec3;
  radius: number;
  rasLo: Vec3;
  rasHi: Vec3;
  ijkToRAS: number[];
  dims: [number, number, number];
  win: number;
  lev: number;
  segments: { num: number; name: string; color: [number, number, number]; voxels: number }[];
  /** The segment at a RAS point, or null for background / outside the grid. Reads the SAME label
   *  stack the views composite (topmost layer wins), so the probe always names what is on screen —
   *  including a segment hidden under an overlap, which a merged single-label lookup would miss. */
  segmentAt(ras: Vec3): { num: number; name: string; color: [number, number, number] } | null;
  /** First segment a world ray enters, with the RAS point where it does — the 3D probe. This walks
   *  the LABELMAP, deliberately not SceneRenderer.pick(): that pick stops where the COMPOSITED
   *  front-to-back opacity reaches 50%, which on a volume-rendered case is the skin or a rib long
   *  before any segment, so it answers "what is the scene showing" and not "which segment is this". */
  segmentAlongRay(origin: Vec3, dir: Vec3): { num: number; name: string; color: [number, number, number]; ras: Vec3 } | null;
  /** Where a segment sits ON ONE SLICE: the centroid of its footprint there, and that footprint's
   *  RAS bounds. The probe card tethers to the centroid instead of the cursor so the leader line
   *  stops wandering, and rings outside the bounds so the card never covers what you are pointing
   *  at. Cached per (segment, plane, offset) — a cursor moving inside one segment recomputes
   *  nothing. Returns null when the segment has no voxels on that slice. */
  segmentSliceFootprint(num: number, orient: "axial" | "coronal" | "sagittal", throughRAS: Vec3): { centroid: Vec3; lo: Vec3; hi: Vec3 } | null;
  /** Tiny AP + lateral silhouettes of one segment, as RGBA tinted with its colour — the "what does
   *  this thing actually look like" chip for a card or a list row. Built for EVERY segment on the
   *  first call (one strided pass over the volume) and cached, because the alternative is a full
   *  pass per segment and a visible hitch on every new hover. */
  segmentThumbnails(num: number): { ap: Uint8ClampedArray; lat: Uint8ClampedArray; size: number } | null;
  mode: "sdf" | "volume";                  // 3D seg render: unified colorized-SDF surface (or none)
  hasSeg: boolean;                         // whether there's a segmentation layer to toggle
  /** What the single-label volume could not represent: a DICOM SEG may define overlapping
   *  segments, and the frame decoded last wins. Null when nothing overlapped. */
  segOverlap: { voxels: number; pairs: [number, number][] } | null;
  /** Toggle the two independent 3D layers (background modality VR + segmentation). */
  setLayers(showVolume: boolean, showSeg: boolean): void;
  /** Continuous 3D-LAYER opacity (0..1): the background VR (scales its transfer-function alpha) and the
   *  whole segmentation (field-level multiplier over per-segment opacity). 0 removes the layer from the
   *  build; >0 composites it. Lets a semi-transparent VR sit behind the segmentation. */
  setVolumeOpacity(o: number): void;
  volumeOpacity(): number;
  /** Swap the 3D VR transfer function to a baked CT preset (LUT + clim + lighting), or null to
   *  restore the grayscale modality VR. Opacity + shift stay applied on top. */
  setVolumePreset(bake: { lut: Uint8Array; clim: [number, number]; shade: [number, number, number, number] } | null): void;
  /** Slicer's VR "Shift": offset the whole VR transfer function along the scalar axis by `hu`
   *  (affects only the 3D volume rendering, not the 2D slice window/level). */
  setVolumeShift(hu: number): void;
  volumeShift(): number;
  setSegOpacity(o: number): void;
  /** 3D segmentation surface smoothing, σ in voxels (0 = raw voxel facets). */
  setSegSmoothing(sigmaVoxels: number): void;
  segSmoothing(): number;
  segOpacity(): number;
  /** Per-segment opacity (0 = hidden, 0.5 = translucent, 1 = opaque) — 3D SDF shell + slice overlay.
   *  Rebakes the colorized overlay and the SDF attr in place. Caller redraws slices afterwards. */
  setSegmentOpacity(num: number, opacity: number): void;
  /** Batched opacity set — updates all, then rebakes the overlay + SDF ONCE (Isolate/Reset over N segments). */
  setSegmentOpacities(entries: [number, number][]): void;
  segmentOpacity(num: number): number;
  /** Binary visibility convenience (opacity 0/1) — kept for tests + callers that only toggle. */
  setSegmentVisible(num: number, visible: boolean): void;
  isSegmentVisible(num: number): boolean;
  // Volume-only ROI crop (Slicer's independent enable + visibility). The box crops the VR but NOT
  // the segmentation. `roi` is the draggable widget; enable applies the clip, visible shows the box.
  roi: RoiWidget;
  setRoiEnabled(on: boolean): void;
  setRoiVisible(on: boolean): void;
  roiEnabled(): boolean;
  roiVisible(): boolean;
  /** Re-apply the clip planes from the current box (after a handle drag) without a rebuild. */
  reclip(): void;
  /** Add/replace demo-supplied fields (CardFields, …) that composite in the SAME 3D ray-march. */
  setExtraFields(fields: Field[]): void;
  /** Write one decoded slice into the volume in place, for a scene that was built before its
   *  data arrived. The MPR planes and the 3D ray-march read the same texture, so both show it
   *  on the next redraw. */
  writeSlice(k: number, slice: Float32Array): void;
  /** Re-window after the real scalar range is known (the placeholder volume's range is not the
   *  data's). Updates the VR transfer function's clim; the MPR window/level is separate. */
  /** The scalar window the GRAYSCALE volume rendering maps (its transfer function's clim) —
   *  the reader's current window/level, so the 3D render reads like the slices do. A VR preset
   *  brings its own clim and takes precedence until it is cleared. */
  setVolumeWindow(lo: number, hi: number): void;
  /** Attach a segmentation to a scene that was built without one — the streaming load builds
   *  the scene from the geometry alone, so the SEG arrives later (often while image slices are
   *  still coming in). Builds the 2D overlay and the 3D SDF, and flips `hasSeg`/`segments`. */
  attachSegmentation(seg: SegLabelmap): void;
  /** Resolves when the GPU has finished baking the 3D segment surfaces (at once with no SEG) —
   *  the moment a loader can truthfully say the scene is ready, not merely submitted. */
  ready(): Promise<void>;
  /** Free the 3D segmentation GPU resources (call before dropping a scene on Spin). */
  destroy(): void;
}

/** Build the renderable scene (3D VR + segmentation iso + MPR) from an idc_tools load. */
export function buildSegrouletteScene(
  gpu: Gpu,
  format: GPUTextureFormat,
  ct: CTVolume,
  seg?: SegLabelmap,
  opts: {
    sdfMaxDim?: number; sdfMaxVoxels?: number; refineDelayMs?: number;
    /** Progress of the 3D surface bake as the GPU works through it (the first bake only). */
    onProgress?: ProgressFn;
  } = {},
): SegrouletteScene {
  const dev = gpu.device;
  const dims = ct.dims;
  const data = ct.vol instanceof Float32Array ? ct.vol : Float32Array.from(ct.vol);
  const clim: [number, number] = [ct.lev - ct.win / 2, ct.lev + ct.win / 2];

  // The source volume: modality-appropriate VR (also the raw scalar the MPR window/levels). This is
  // the ONLY clippable field — the ROI crop spares the segmentation (seg fields are clippable:false).
  // VR transfer function: the grayscale modality LUT is the default; a CT preset can swap in a
  // colored LUT + its own clim + lighting. `base*` hold the ACTIVE VR TF (grayscale or preset);
  // the originals restore it. `volShift` offsets the whole TF along the scalar axis (Slicer's VR
  // "Shift"). scaledVolLut scales the active LUT's alpha for the live opacity control.
  const grayLut = modalityLUT(ct.modality);
  const grayClim: [number, number] = [clim[0], clim[1]];   // mutable: setVolumeWindow re-windows it
  const grayShade: [number, number, number, number] = [0.25, 0.7, 0.45, 20];
  let baseVolLut = grayLut;
  let baseClim: [number, number] = [clim[0], clim[1]];
  let baseShade: [number, number, number, number] = [grayShade[0], grayShade[1], grayShade[2], grayShade[3]];
  let volShift = 0;
  const scaledVolLut = (o: number): Uint8Array => {
    const l = baseVolLut.slice();
    for (let i = 0; i < 256; i++) l[i * 4 + 3] = Math.round(l[i * 4 + 3] * o);
    return l;
  };
  const volumeField = new ImageField(dev, data, dims, [1, 1, 1], baseVolLut, {
    clim, ijkToRAS: ct.ijkToRAS, shade: baseShade,
  });

  /** The label stack: layer 0 plus any overlap layers (one for the ordinary SEG). */
  const layersOf = (sg: SegLabelmap): Uint8Array[] => [sg.lab, ...(sg.extra ?? [])];
  /** The stack flattened to one label per voxel, upper layers winning — what the 3D SDF and the
   *  isotropic resample take, since a distance field holds one material per voxel. The 2D
   *  overlay does NOT use this: that is the whole point of keeping the layers. */
  const mergedLabels = (sg: SegLabelmap): Uint8Array => {
    const stack = layersOf(sg);
    if (stack.length === 1) return sg.lab;
    const out = new Uint8Array(sg.lab);
    for (let l = 1; l < stack.length; l++) {
      const lay = stack[l];
      for (let i = 0; i < lay.length; i++) if (lay[i]) out[i] = lay[i];
    }
    return out;
  };

  // ---- segment silhouettes (AP + lateral) ----------------------------------------------------
  const THUMB = 64;
  const thumbs = new Map<number, { ap: Uint8ClampedArray; lat: Uint8ClampedArray }>();
  let thumbsBuilt = false;
  /** One strided pass over the labelmap filling every segment's two silhouettes at once. Projected
   *  in RAS, not IJK, so the views are anatomically right whatever the acquisition orientation:
   *  AP is (R across, S up) with patient-right on the left like a radiograph; lateral is (A across,
   *  S up). Each view is letterboxed to its own mm extent so a long bone is not squashed square. */
  const buildThumbs = () => {
    if (thumbsBuilt || !seg) return;
    thumbsBuilt = true;
    const stack = layersOf(seg);
    const M = ct.ijkToRAS;
    // SUPERSAMPLE. The chip is 64px, but a 64px depth map is too coarse to carry a surface: its
    // gradient is quantised to a handful of slopes and everything shades flat. Build at 4x and box
    // down-filter at the end — the normals come from a height field with real detail, and the
    // outline and specular land antialiased instead of stair-stepped.
    const SS = 4, HR = THUMB * SS;
    // Sample the grid finely enough to fill HR; the voxels, not the stride, should be the limit.
    const stride = Math.max(1, Math.round(Math.cbrt((dims[0] * dims[1] * dims[2]) / 2e7)));
    const at = (i: number, j: number, k: number) => {
      const idx = (k * dims[1] + j) * dims[0] + i;
      for (let l = stack.length - 1; l >= 0; l--) if (stack[l][idx]) return stack[l][idx];
      return 0;
    };

    // PASS 1 — each segment's own RAS bounds. Fitting every silhouette to the WHOLE volume would
    // draw a kidney as specks in a mostly empty square; the point of the chip is the shape.
    const bb = new Map<number, { lo: Vec3; hi: Vec3 }>();
    for (let k = 0; k < dims[2]; k += stride) for (let j = 0; j < dims[1]; j += stride) for (let i = 0; i < dims[0]; i += stride) {
      const v = at(i, j, k); if (!v) continue;
      const R = M[0] * i + M[1] * j + M[2] * k + M[3];
      const A = M[4] * i + M[5] * j + M[6] * k + M[7];
      const S = M[8] * i + M[9] * j + M[10] * k + M[11];
      let e = bb.get(v);
      if (!e) { e = { lo: [R, A, S], hi: [R, A, S] }; bb.set(v, e); continue; }
      if (R < e.lo[0]) e.lo[0] = R; if (R > e.hi[0]) e.hi[0] = R;
      if (A < e.lo[1]) e.lo[1] = A; if (A > e.hi[1]) e.hi[1] = A;
      if (S < e.lo[2]) e.lo[2] = S; if (S > e.hi[2]) e.hi[2] = S;
    }
    const sp0 = spacingFromIjkToRAS(ct.ijkToRAS);
    // Spacing per RAS axis, not per IJK axis: a sample stands for a block that is thin in-plane and
    // THICK along the slice normal, and treating it as a cube is what stamps the chips with stairs.
    const rasSpacing = (axis: 0 | 1 | 2) => {
      let best = 0, mag = -1;
      for (let c = 0; c < 3; c++) { const m = Math.abs(ct.ijkToRAS[axis * 4 + c]); if (m > mag) { mag = m; best = c; } }
      return sp0[best];
    };
    const spR = rasSpacing(0) * stride, spA = rasSpacing(1) * stride, spS = rasSpacing(2) * stride;
    const blockMm = Math.max(spR, spA, spS);
    const PAD = 4 * SS;
    const fit = (wMm: number, hMm: number) => {
      // A single-voxel segment has a zero-extent bbox; dividing by it sends the scale to infinity
      // and the splat below tries to fill an unbounded square. Floor the extent at one block.
      const sc = (HR - 2 * PAD) / Math.max(blockMm, wMm, hMm);
      return { sc, ox: PAD + ((HR - 2 * PAD) - wMm * sc) / 2, oy: PAD + ((HR - 2 * PAD) - hMm * sc) / 2 };
    };
    const frames = new Map<number, { ap: { sc: number; ox: number; oy: number }; lat: { sc: number; ox: number; oy: number } }>();
    const NO = -Infinity;
    const depth = new Map<number, { ap: Float32Array; lat: Float32Array }>();
    for (const [v, e] of bb) {
      frames.set(v, { ap: fit(e.hi[0] - e.lo[0], e.hi[2] - e.lo[2]), lat: fit(e.hi[1] - e.lo[1], e.hi[2] - e.lo[2]) });
      depth.set(v, { ap: new Float32Array(HR * HR).fill(NO), lat: new Float32Array(HR * HR).fill(NO) });
    }

    // PASS 2 — DEPTH, not coverage. Each view keeps the NEAREST sample along its own view axis
    // (AP looks down -A, so nearer = larger A; LAT looks down -R, nearer = larger R), which gives
    // a height field that can be lit. A flat occupancy mask can only ever be a paper cut-out.
    const splat = (buf: Float32Array, x: number, y: number, wRaw: number, hRaw: number, z: number) => {
      const nw = Math.max(1, Math.min(HR, wRaw)), nh = Math.max(1, Math.min(HR, hRaw));
      for (let dy = 0; dy < nh; dy++) {
        const py = y + dy; if (py < 0 || py >= HR) continue;
        for (let dx = 0; dx < nw; dx++) {
          const px = x + dx; if (px < 0 || px >= HR) continue;
          const o = py * HR + px;
          if (z > buf[o]) buf[o] = z;
        }
      }
    };
    for (let k = 0; k < dims[2]; k += stride) for (let j = 0; j < dims[1]; j += stride) for (let i = 0; i < dims[0]; i += stride) {
      const v = at(i, j, k); if (!v) continue;
      const f = frames.get(v), e = bb.get(v), d = depth.get(v);
      if (!f || !e || !d) continue;
      const R = M[0] * i + M[1] * j + M[2] * k + M[3];
      const A = M[4] * i + M[5] * j + M[6] * k + M[7];
      const S = M[8] * i + M[9] * j + M[10] * k + M[11];
      splat(d.ap, Math.round(f.ap.ox + (e.hi[0] - R) * f.ap.sc), Math.round(f.ap.oy + (e.hi[2] - S) * f.ap.sc), Math.ceil(spR * f.ap.sc), Math.ceil(spS * f.ap.sc), A);
      splat(d.lat, Math.round(f.lat.ox + (e.hi[1] - A) * f.lat.sc), Math.round(f.lat.oy + (e.hi[2] - S) * f.lat.sc), Math.ceil(spA * f.lat.sc), Math.ceil(spS * f.lat.sc), R);
    }

    // Smooth the height field WITHOUT bleeding into empty space — averaging in the background would
    // bevel the outline inward and eat the very rim we want to keep sharp.
    // Smooth the height field WITHOUT bleeding into empty space — averaging in the background would
    // bevel the outline inward and eat the very rim we want to keep sharp. Separable, and sized per
    // axis to the block the samples came from: on a 3mm-slice CT the vertical terraces are several
    // times taller than the in-plane ones, and one isotropic kernel either leaves stairs or mushes
    // the shape sideways to remove them.
    const blurAxis = (src: Float32Array, r: number, horizontal: boolean) => {
      if (r < 1) return src;
      const out = new Float32Array(HR * HR);
      for (let y = 0; y < HR; y++) for (let x = 0; x < HR; x++) {
        const o = y * HR + x;
        if (src[o] === NO) { out[o] = NO; continue; }
        let sum = 0, n = 0;
        for (let t = -r; t <= r; t++) {
          const px = horizontal ? x + t : x, py = horizontal ? y : y + t;
          if (px < 0 || py < 0 || px >= HR || py >= HR) continue;
          const z = src[py * HR + px];
          if (z !== NO) { sum += z; n++; }
        }
        out[o] = n ? sum / n : src[o];
      }
      return out;
    };
    const smooth = (src: Float32Array, rx: number, ry: number) => {
      let d = src;
      for (let pass = 0; pass < 2; pass++) {       // box x2 ~ Gaussian, cheap and separable
        d = blurAxis(d, rx, true);
        d = blurAxis(d, ry, false);
      }
      return d;
    };

    /** Shade one view at HR, then box down-filter to the THUMB-sized RGBA chip. */
    const render = (dsrc: Float32Array, out: Uint8ClampedArray, rgb: [number, number, number], mmPerPx: number, rx: number, ry: number) => {
      const d = smooth(dsrc, rx, ry);
      // Saturate the base colour before lighting. Segment colours are chosen to be distinguishable
      // as flat swatches, which makes them pale once a shading ramp multiplies them down; pushing
      // them away from their own luminance keeps the chip reading as that segment's colour.
      const lum = rgb[0] * 0.30 + rgb[1] * 0.59 + rgb[2] * 0.11;
      const SAT = 1.35;
      const sr = Math.min(1, Math.max(0, lum + (rgb[0] - lum) * SAT));
      const sg = Math.min(1, Math.max(0, lum + (rgb[1] - lum) * SAT));
      const sb = Math.min(1, Math.max(0, lum + (rgb[2] - lum) * SAT));
      const hi = new Float32Array(HR * HR * 4);
      const get = (x: number, y: number) => (x < 0 || y < 0 || x >= HR || y >= HR ? NO : d[y * HR + x]);
      const covered = (x: number, y: number) => get(x, y) !== NO;
      const RIM_PX = Math.max(2, Math.round(SS * 0.75));
      for (let y = 0; y < HR; y++) for (let x = 0; x < HR; x++) {
        const o = y * HR + x;
        if (d[o] === NO) continue;
        // Central differences where both neighbours exist, one-sided at the border, so the normal
        // does not swing wildly right where the outline term is most sensitive.
        const l = get(x - 1, y), r = get(x + 1, y), u = get(x, y - 1), dn = get(x, y + 1);
        const dzdx = (l !== NO && r !== NO) ? (r - l) / 2 : (r !== NO ? r - d[o] : (l !== NO ? d[o] - l : 0));
        const dzdy = (u !== NO && dn !== NO) ? (dn - u) / 2 : (dn !== NO ? dn - d[o] : (u !== NO ? d[o] - u : 0));
        // Height is mm, the grid is px: convert so the normal has a true aspect ratio.
        let nx = -dzdx / mmPerPx, ny = -dzdy / mmPerPx, nz = 1;
        const inv = 1 / Math.hypot(nx, ny, nz); nx *= inv; ny *= inv; nz *= inv;
        const LX = -0.42, LY = -0.62, LZ = 0.66;             // key light over the viewer's left shoulder
        const lam = Math.max(0, nx * LX + ny * LY + nz * LZ);
        const hx = LX, hy = LY, hz = LZ + 1, hl = 1 / Math.hypot(hx, hy, hz);
        const spec = Math.pow(Math.max(0, (nx * hx + ny * hy + nz * hz) * hl), 26) * 0.85;
        // A cool fill from the opposite side keeps the shadowed face from going to mud, so the
        // key can be pushed much harder without losing the form in the dark half.
        const fill = Math.max(0, nx * 0.55 + ny * 0.35 + nz * 0.42) * 0.22;
        // Surfaces tangent to the view direction ARE the silhouette; darkening them is what reads
        // as a drawn edge, and it falls off smoothly into the lit face instead of ringing it.
        const rim = Math.pow(Math.max(0, nz), 0.5);
        // Gamma on the diffuse term is where the punch comes from: it stretches the midtones the
        // shape actually lives in, instead of the flat 0.3-to-1 ramp a plain Lambert gives.
        let k = (0.10 + 1.05 * Math.pow(lam, 0.78) + fill) * (0.20 + 0.80 * rim);
        // Explicit outline a couple of HR pixels wide at the coverage boundary, so the shape has a
        // definite edge even where it happens to face the camera straight on. At 4x it down-filters
        // to a soft sub-pixel line rather than a hard black staircase.
        let edge = false;
        for (let dy = -RIM_PX; dy <= RIM_PX && !edge; dy++) {
          for (let dx = -RIM_PX; dx <= RIM_PX; dx++) {
            if (dx * dx + dy * dy > RIM_PX * RIM_PX) continue;
            if (!covered(x + dx, y + dy)) { edge = true; break; }
          }
        }
        if (edge) k *= 0.22;
        const q = o * 4;
        hi[q] = Math.min(1, sr * k + (edge ? 0 : spec));
        hi[q + 1] = Math.min(1, sg * k + (edge ? 0 : spec));
        hi[q + 2] = Math.min(1, sb * k + (edge ? 0 : spec));
        hi[q + 3] = 1;
      }
      // Box down-filter SSxSS. Colour is averaged over COVERED samples only (averaging in
      // transparent black would darken every edge pixel toward soot); alpha is the coverage
      // fraction, which is what antialiases the outline.
      for (let y = 0; y < THUMB; y++) for (let x = 0; x < THUMB; x++) {
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
          const q = ((y * SS + sy) * HR + (x * SS + sx)) * 4;
          a += hi[q + 3];
          if (hi[q + 3] > 0) { r += hi[q]; g += hi[q + 1]; b += hi[q + 2]; n++; }
        }
        const o = (y * THUMB + x) * 4;
        if (!n) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; continue; }
        out[o] = Math.round((r / n) * 255);
        out[o + 1] = Math.round((g / n) * 255);
        out[o + 2] = Math.round((b / n) * 255);
        out[o + 3] = Math.round((a / (SS * SS)) * 255);
      }
    };

    for (const sg of segments) {
      const d = depth.get(sg.num), f = frames.get(sg.num);
      if (!d || !f) continue;
      const t = { ap: new Uint8ClampedArray(THUMB * THUMB * 4), lat: new Uint8ClampedArray(THUMB * THUMB * 4) };
      // Blur radius = half the block the samples covered, per axis, in HR pixels.
      const rr = (mm: number, sc: number) => Math.max(1, Math.round(mm * sc * 0.5));
      render(d.ap, t.ap, sg.color, 1 / f.ap.sc, rr(spR, f.ap.sc), rr(spS, f.ap.sc));
      render(d.lat, t.lat, sg.color, 1 / f.lat.sc, rr(spA, f.lat.sc), rr(spS, f.lat.sc));
      thumbs.set(sg.num, t);
    }
  };

  /** (segment, plane, offset) -> slice footprint. Cleared on a new case via the scene rebuild. */
  const footprintCache = new Map<string, { centroid: Vec3; lo: Vec3; hi: Vec3 } | null>();
  // RAS -> IJK for the probe. Built once from ijkToRAS (row-major) -> column-major -> inverse.
  const rasToIjk = invert(transpose4(ct.ijkToRAS));
  /** Topmost non-zero label at a RAS point, or 0. Nearest-voxel: a probe names the voxel you are
   *  pointing at, and interpolating label numbers would invent segments that are not there. */
  // The layer stack is rebuilt by layersOf() on every call, and a ray probe calls this thousands of
  // times per pointermove — so cache it per labelmap. (Allocating an array per voxel sample was
  // enough on its own to make a tolerant ray march visibly stall the main thread.)
  let stackFor: { sg: SegLabelmap; layers: Uint8Array[] } | null = null;
  const labelAtRas = (sg: SegLabelmap, ras: Vec3): number => {
    const p = applyMat4(rasToIjk, ras);
    const i = Math.round(p[0]), j = Math.round(p[1]), k = Math.round(p[2]);
    if (i < 0 || j < 0 || k < 0 || i >= dims[0] || j >= dims[1] || k >= dims[2]) return 0;
    const idx = (k * dims[1] + j) * dims[0] + i;
    if (!stackFor || stackFor.sg !== sg) stackFor = { sg, layers: layersOf(sg) };
    const stack = stackFor.layers;
    for (let l = stack.length - 1; l >= 0; l--) if (stack[l][idx]) return stack[l][idx];
    return 0;
  };

  // Pass 1: enumerate the segments + build the 256-entry colour palette. No GPU baking yet — we
  // decide iso vs colorized from the count first.
  //
  // EVERY non-empty segment is listed. Size is a DISPLAY decision, never an existence one: an
  // earlier build dropped anything past 60% of the grid, back when each segment cost its own SDF
  // texture against a 16-binding limit. That limit is gone (one merged SDF + a palette), but the
  // rule outlived it and silently deleted real anatomy — MOOSE clin_ct_body's "Trunk" fills ~68%
  // of a trunk-cropped CT, which is the series' whole point, and it vanished from the list with no
  // way to get it back. What a big segment actually does is ENCLOSE the others, so the fix is a
  // default opacity, not an exclusion: it starts translucent (or hidden, if it is just the field
  // of view) and the per-segment control takes it anywhere.
  const COVER_FRACTION = 0.5;     // encloses the rest of the scene → start translucent
  const GRID_FRACTION = 0.98;     // indistinguishable from the whole grid → carries no shape, start hidden
  const segments: { num: number; name: string; color: [number, number, number]; voxels: number }[] = [];
  const palette = new Float32Array(256 * 4);
  /** Starting opacity per segment when the user has not set one (see COVER_/GRID_FRACTION). */
  const defaultOpacity = new Map<number, number>();
  const enumerateSegments = (sg: SegLabelmap) => {
    segments.length = 0;
    palette.fill(0);
    defaultOpacity.clear();
    const total = dims[0] * dims[1] * dims[2];
    const stack = layersOf(sg);
    // Every segment's voxel count in ONE pass over the stack. Counting each segment with its own
    // scan was O(segments x voxels) — 1.2 G reads for a 68-segment TotalSegmentator SEG, seconds
    // of frozen page after the download, and the longest silent step of the whole load.
    const counts = new Uint32Array(256);
    for (const lay of stack) for (let i = 0; i < lay.length; i++) counts[lay[i]]++;
    for (const [num, r, g, b] of sg.colors) {
      if (num === 0) continue;                                      // background / unlabeled
      // Across the WHOLE stack: an overlapped segment lives in an upper layer, and counting only
      // layer 0 would call it empty and drop it from the scene entirely.
      const n = num < 256 ? counts[num] : 0;
      if (!n) continue;                                             // genuinely empty
      // A black RecommendedDisplayCIELabValue is legal and some writers emit it; it must not mean
      // "invisible". Fall back to a distinct hue rather than dropping the segment.
      let rgb: [number, number, number] = [r, g, b];
      if (r === 0 && g === 0 && b === 0) rgb = hueColor(segments.length);
      if (num < 256) { palette[num * 4] = rgb[0]; palette[num * 4 + 1] = rgb[1]; palette[num * 4 + 2] = rgb[2]; palette[num * 4 + 3] = 1; }
      defaultOpacity.set(num, n > total * GRID_FRACTION ? 0 : n > total * COVER_FRACTION ? 0.35 : 1);
      segments.push({ num, name: sg.names[num] ?? `Segment ${num}`, color: rgb, voxels: n });
    }
  };
  if (seg) enumerateSegments(seg);

  // Per-segment opacity (tri-state in the UI: 1 → 0.5 → 0 → 1). Default 1 (opaque); 0 = hidden, 0.5 =
  // translucent surface. Baking uses a palette whose alpha is the per-segment opacity (the colorized
  // overlay dims with it; the SDF attr renders the shell at that opacity).
  const segOpacity = new Map<number, number>();
  const opacityOf = (num: number) => segOpacity.get(num) ?? defaultOpacity.get(num) ?? 1;
  const visPalette = (): Float32Array => {
    const p = palette.slice();
    for (const s of segments) if (s.num < 256) p[s.num * 4 + 3] = opacityOf(s.num);
    return p;
  };

  // 2D slice overlay: full-res colorized labelmap (crisp per-voxel fill; visPalette() alpha 0 hides).
  // σ=0 is NOT a tuning choice — the colorize bake blurs ALPHA while carrying RGB from the centre
  // tap, so any σ>0 gives background voxels (RGB black) a nonzero alpha: a dark halo around every
  // segment, and an outline pass that edge-detects a smeared field into broken/doubled contours.
  // Slice overlay crisp (σ=0), 3D field smoothed — same split as SegmentationDisplayableManager.
  //
  // When the SEG has OVERLAPPING segments it arrives as a stack of label layers instead, and the
  // overlay switches to the label+palette path: the layers are uploaded stacked along z into one
  // r8uint texture and the slice shader composites them, so an overlap reads as the blend of its
  // segments rather than as whichever was decoded last. That path also costs 1 byte per voxel per
  // layer against the colorized bake's 4, and re-colouring is a 2 KB palette write rather than a
  // re-bake of the whole volume.
  let colorTex: GPUTexture | undefined;
  let labelTex: GPUTexture | undefined;
  let paletteTex: GPUTexture | undefined;
  let labelLayers = 0;
  /** Upload the per-segment colours + opacities the shader reads (palette row 1). */
  const writePalette = () => {
    if (!paletteTex) return;
    const p = visPalette();
    const row = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      row[i * 4] = Math.round(p[i * 4] * 255);
      row[i * 4 + 1] = Math.round(p[i * 4 + 1] * 255);
      row[i * 4 + 2] = Math.round(p[i * 4 + 2] * 255);
      row[i * 4 + 3] = Math.round(p[i * 4 + 3] * 255);
    }
    dev.queue.writeTexture({ texture: paletteTex, origin: [0, 1] }, row, { bytesPerRow: 256 * 4 }, [256, 1]);
  };
  /** Build the stacked label texture + palette for a SEG whose segments overlap. */
  const buildLabelOverlay = (sg: SegLabelmap) => {
    const stack = layersOf(sg);
    labelLayers = stack.length;
    labelTex?.destroy();
    labelTex = dev.createTexture({
      size: [dims[0], dims[1], dims[2] * labelLayers], dimension: "3d", format: "r8uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    for (let l = 0; l < stack.length; l++) {
      dev.queue.writeTexture(
        { texture: labelTex, origin: [0, 0, l * dims[2]] }, stack[l],
        { bytesPerRow: dims[0], rowsPerImage: dims[1] }, [dims[0], dims[1], dims[2]],
      );
    }
    if (!paletteTex) {
      paletteTex = dev.createTexture({
        size: [256, 2], format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
    }
    writePalette();
  };
  /** Point the slice renderer at whichever overlay this SEG needs. */
  const applyOverlay = () => {
    slice.setTextures(volumeField.volumeTexture(), colorTex);
    slice.setLabelOverlay(labelTex ?? null, paletteTex ?? null, labelLayers);
  };
  const makeOverlay = (sg: SegLabelmap) => {
    if ((sg.extra?.length ?? 0) > 0) buildLabelOverlay(sg);
    else colorTex = bakeColorizeRGBA(dev, sg.lab, dims, visPalette(), SLICE_OVERLAY_SIGMA);
  };
  if (seg) makeOverlay(seg);

  // 3D segmentation = ONE field for every segment (algorithms/ + logic/): the whole labelmap
  // (downsampled to the SDF cap) → SegmentationLogic's label renderer. Per-segment colour + opacity via
  // the palette (a palette write); visibility = opacity 0 (a re-bake). clippable:false so the ROI crops
  // only the background VR, not the segmentation.
  let mode: "sdf" | "volume" = "volume";
  let segLogic: SegmentationLogic | undefined;
  let editable: EditableSegmentation | undefined;
  // 3D surface smoothing (σ, voxels): the SDF distance blur. Kept here, not only inside the
  // logic, because a streaming load builds the SDF AFTER the user may have moved the control.
  let segSigma = 1.0;
  const buildSdf = (sg: SegLabelmap) => {
    // The image's own grid, downsampled only as far as the budget needs (never upsampled: the label
    // renderer works on anisotropic grids, as Slicer does, and its smoothing rules are defined in the
    // image's voxels — the SDF shell's isotropic upsampling of thick slices only fabricated stairs).
    // sdfMaxVoxels caps memory so a weaker device coarsens instead of OOMing; `coarsened` → we
    // surfaced fewer voxels than ideal.
    const cap = resampleToFit(mergedLabels(sg), dims, ct.ijkToRAS, opts.sdfMaxDim ?? SDF_MAX_DIM, opts.sdfMaxVoxels);
    if (cap.coarsened) console.warn(`SEGRoulette: SDF grid coarsened to fit the device memory budget (${cap.dims.join("×")}, ${cap.vox.toFixed(2)}mm) — a remote render server would allow full resolution.`);
    editable = new EditableSegmentation(dev, cap.dims, { ijkToRAS: cap.ijkToRAS });
    // Real data often has EMBEDDED/adjacent labels (tumor in liver, cyst clusters): auto-pick the
    // multi-material interface field ("all") so internal label↔label boundaries surface too, else the
    // crisp outer shell for segments separated by background (ribs/vertebrae render identically).
    const boundaryMode = labelmapHasInternalBoundary(cap.lab, cap.dims) ? "all" : "outer";
    // Smooth as Slicer does on the ORIGINAL grid (σ in voxels of its largest spacing, gaps filled in its
    // voxels), not the finer isotropic resample: a thick-slice CT is smoothed across its slices.
    const m = ct.ijkToRAS, sourceSpacingMm = [0, 1, 2].map((c) => Math.hypot(m[c], m[4 + c], m[8 + c])) as [number, number, number];
    segLogic = new SegmentationLogic(dev, editable, { opacity: 1.0, boundaryMode, sigmaVoxels: segSigma, sourceSpacingMm, refineDelayMs: opts.refineDelayMs, onProgress: opts.onProgress });
    for (const s of segments) { segLogic.setLabelColor(s.num, s.color); segLogic.setLabelOpacity(s.num, opacityOf(s.num)); }
    editable.loadLabelmap(cap.lab);   // fast bake
    segLogic.refineNow();             // static scene → high-quality bake now
    segLogic.onProgress = undefined;  // that bake reports; a later toggle's re-bake is not a load
    mode = "sdf";
  };
  if (seg && segments.length > 0) buildSdf(seg);
  let hasSeg = !!segLogic;

  const scene = new SceneRenderer(gpu, format);
  const [rasLo, rasHi] = volumeField.aabb();
  const roi = createRoiWidget(rasLo, rasHi, { coverage: 0.35 });

  // Central state + rebuild. build() creates the uniform buffer (so setBackground/clip must FOLLOW
  // it) and re-packs the shader, so every visibility/crop change funnels through here.
  let volumeOpacity = 1, segLayerOpacity = 1;   // 3D layer opacities (segLayerOpacity = global seg multiplier; distinct from the per-segment `segOpacity` map)
  let showVolume = true, showSeg = hasSeg;   // derived: opacity > 0 (field present in the scene build)
  let roiEnabled = false, roiVisible = false;
  const currentSegFields = (): Field[] => segLogic ? [segLogic.field()] : [];
  let extraFields: Field[] = [];   // demo-supplied fields (e.g. CardFields) composited in the same march
  const rebuild = () => {
    const f: Field[] = [];
    if (showVolume) f.push(volumeField);
    if (showSeg) f.push(...currentSegFields());
    if (roiVisible) { f.push(roi.box, roi.handles); }
    f.push(...extraFields);
    scene.build(f);                                    // may be empty → blank 3D (a valid state)
    scene.setBackground(0.05, 0.06, 0.09);
    if (roiEnabled) scene.setClipBox(roi.lo(), roi.hi()); else scene.clearClip();
  };
  rebuild();

  // Re-bake the 2D slice-overlay colorized texture from the current per-segment palette (alpha =
  // opacity). The 3D seg is the SDF field (updated separately via setLabelOpacity); this feeds only
  // the MPR overlay. Cheap enough for an occasional toggle.
  const rebakeColorized = () => {
    if (!seg) return;
    if (labelTex) { writePalette(); return; }       // label path: re-colouring is a palette write
    const nt = bakeColorizeRGBA(dev, seg.lab, dims, visPalette(), SLICE_OVERLAY_SIGMA);
    const old = colorTex;
    colorTex = nt;
    slice.setTextures(volumeField.volumeTexture(), colorTex);
    old?.destroy();                                 // one owner destroys the retired texture
  };

  const slice = new SliceRenderer(gpu, format);
  slice.setVolume(volumeField.patientToTexture(), rasLo, rasHi);
  applyOverlay();
  slice.setWindowLevel(ct.win, ct.lev);
  slice.setOverlayOpacity(seg ? 0.5 : 0);

  const center: Vec3 = [(rasLo[0] + rasHi[0]) / 2, (rasLo[1] + rasHi[1]) / 2, (rasLo[2] + rasHi[2]) / 2];
  const radius = Math.hypot(rasHi[0] - rasLo[0], rasHi[1] - rasLo[1], rasHi[2] - rasLo[2]) / 2;
  return {
    scene, slice, center, radius, rasLo, rasHi, ijkToRAS: ct.ijkToRAS, dims, win: ct.win, lev: ct.lev,
    segments, mode, hasSeg, roi,
    segOverlap: seg?.overlap && seg.overlap.voxels > 0 ? seg.overlap : null,
    segmentThumbnails(num) {
      if (!seg) return null;
      buildThumbs();
      const t = thumbs.get(num);
      return t ? { ap: t.ap, lat: t.lat, size: THUMB } : null;
    },
    segmentSliceFootprint(num, orient, throughRAS) {
      if (!seg) return null;
      // The MPR planes are RAS axis-aligned, so "the slice" is one fixed coordinate and two free
      // axes — no basis needed. Scanning in RAS rather than in IJK keeps this correct for an
      // oblique ijkToRAS, where a slice is NOT a plane of the voxel grid.
      const fixed = orient === "axial" ? 2 : orient === "coronal" ? 1 : 0;
      const a = fixed === 0 ? 1 : 0, b = fixed === 2 ? 1 : 2;
      const key = `${num}|${orient}|${throughRAS[fixed].toFixed(3)}`;
      const cached = footprintCache.get(key);
      if (cached !== undefined) return cached;
      const sp = spacingFromIjkToRAS(ct.ijkToRAS);
      const step = Math.max(0.3, Math.min(sp[0], sp[1], sp[2]));
      const probe: Vec3 = [0, 0, 0];
      probe[fixed] = throughRAS[fixed];
      let n = 0, sa = 0, sb = 0;
      let loA = Infinity, hiA = -Infinity, loB = Infinity, hiB = -Infinity;
      for (let va = rasLo[a]; va <= rasHi[a]; va += step) {
        probe[a] = va;
        for (let vb = rasLo[b]; vb <= rasHi[b]; vb += step) {
          probe[b] = vb;
          if (labelAtRas(seg, probe) !== num) continue;
          n++; sa += va; sb += vb;
          if (va < loA) loA = va; if (va > hiA) hiA = va;
          if (vb < loB) loB = vb; if (vb > hiB) hiB = vb;
        }
      }
      let out: { centroid: Vec3; lo: Vec3; hi: Vec3 } | null = null;
      if (n) {
        const c: Vec3 = [0, 0, 0], lo: Vec3 = [0, 0, 0], hi: Vec3 = [0, 0, 0];
        c[fixed] = lo[fixed] = hi[fixed] = throughRAS[fixed];
        c[a] = sa / n; c[b] = sb / n;
        lo[a] = loA; hi[a] = hiA; lo[b] = loB; hi[b] = hiB;
        out = { centroid: c, lo, hi };
      }
      // Bounded: a long hover across a big case would otherwise keep every slice it ever touched.
      if (footprintCache.size > 256) footprintCache.clear();
      footprintCache.set(key, out);
      return out;
    },
    segmentAlongRay(origin, dir) {
      if (!seg) return null;
      const L = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      const d: Vec3 = [dir[0] / L, dir[1] / L, dir[2] / L];
      // Slab test against the volume's RAS AABB, so the march only covers the span that can hit.
      let t0 = 0, t1 = Infinity;
      for (let a = 0; a < 3; a++) {
        if (Math.abs(d[a]) < 1e-9) { if (origin[a] < rasLo[a] || origin[a] > rasHi[a]) return null; continue; }
        const ta = (rasLo[a] - origin[a]) / d[a], tb = (rasHi[a] - origin[a]) / d[a];
        t0 = Math.max(t0, Math.min(ta, tb));
        t1 = Math.min(t1, Math.max(ta, tb));
      }
      if (t1 <= t0) return null;
      // Half a voxel per step: fine enough that a thin structure (a rib, a vessel wall) is not
      // stepped over, coarse enough that a hover stays well inside one frame on the CPU.
      const sp = spacingFromIjkToRAS(ct.ijkToRAS);
      const step = Math.max(0.25, Math.min(sp[0], sp[1], sp[2]) * 0.5);
      const visible = (num: number) => {
        if (!num) return null;
        const sgm = segments.find((x) => x.num === num);
        // Walk past a segment the user has hidden: a probe must name what is VISIBLE, not what the
        // labelmap happens to hold behind an opacity of zero.
        return sgm && opacityOf(num) > 0 ? sgm : null;
      };
      const march = (tol: number) => {
        for (let t = t0; t <= t1; t += step) {
          const ras: Vec3 = [origin[0] + d[0] * t, origin[1] + d[1] * t, origin[2] + d[2] * t];
          const sgm = visible(labelAtRas(seg!, ras));
          if (sgm) return { num: sgm.num, name: sgm.name, color: sgm.color, ras };
          if (tol <= 0) continue;
          // Tolerant retry: the 3D surface is an SDF SHELL built from a smoothed distance field, so
          // the thing you see is up to a voxel or two outside the binary labelmap — most of all at
          // grazing angles, where that slack covers a lot of screen. An exact-voxel ray therefore
          // misses exactly where the user is most likely to aim: the edge of a structure.
          for (let a = 0; a < 6; a++) {
            const o2: Vec3 = [ras[0], ras[1], ras[2]];
            o2[a >> 1] += (a & 1) ? tol : -tol;
            const s2 = visible(labelAtRas(seg!, o2));
            if (s2) return { num: s2.num, name: s2.name, color: s2.color, ras: o2 };
          }
        }
        return null;
      };
      // Exact first (cheap, and it is the right answer whenever the cursor is truly on a segment);
      // only widen when that finds nothing, so an interior hit is never pre-empted by a neighbour.
      return march(0) ?? march(Math.max(sp[0], sp[1], sp[2]) * 1.5);
    },
    segmentAt(ras) {
      if (!seg) return null;
      const num = labelAtRas(seg, ras);
      if (!num) return null;
      const s = segments.find((x) => x.num === num);
      return s ? { num: s.num, name: s.name, color: s.color } : null;
    },
    writeSlice(k, slice) { volumeField.updateSlab(k, slice); },
    setVolumeWindow(lo, hi) {
      grayClim[0] = lo; grayClim[1] = hi;
      if (baseVolLut === grayLut) { baseClim = [lo, hi]; volumeField.setClim(lo, hi); }
    },
    attachSegmentation(sg) {
      seg = sg;
      // A streaming load replaces the labelmap, so everything derived from it is stale.
      thumbs.clear(); thumbsBuilt = false; footprintCache.clear();
      enumerateSegments(sg);
      if (!segments.length) return;             // every segment was empty — nothing to show
      colorTex?.destroy();
      colorTex = undefined;
      makeOverlay(sg);
      applyOverlay();
      buildSdf(sg);
      hasSeg = !!segLogic;
      showSeg = hasSeg && segLayerOpacity > 0.001;
      this.hasSeg = hasSeg;
      this.mode = mode;
      this.segments = segments;
      this.segOverlap = sg.overlap && sg.overlap.voxels > 0 ? sg.overlap : null;
      rebuild();
    },
    setLayers(sv, ss) { this.setVolumeOpacity(sv ? 1 : 0); this.setSegOpacity(ss ? 1 : 0); },
    setVolumeOpacity(o) {
      volumeOpacity = Math.max(0, Math.min(1, o));
      const was = showVolume; showVolume = volumeOpacity > 0.001;
      volumeField.setLUT(scaledVolLut(volumeOpacity));         // scale the VR transfer-function alpha
      if (was !== showVolume) rebuild();                        // add/remove the VR field only when crossing 0
    },
    volumeOpacity: () => volumeOpacity,
    setVolumePreset(bake) {
      if (bake) { baseVolLut = bake.lut; baseClim = [bake.clim[0], bake.clim[1]]; baseShade = bake.shade; }
      else { baseVolLut = grayLut; baseClim = [grayClim[0], grayClim[1]]; baseShade = grayShade; }
      volumeField.setLUT(scaledVolLut(volumeOpacity));
      volumeField.setClim(baseClim[0] + volShift, baseClim[1] + volShift);
      volumeField.setShade(baseShade);
      scene.syncUniforms();
    },
    setVolumeShift(hu) {
      volShift = hu;
      volumeField.setClim(baseClim[0] + volShift, baseClim[1] + volShift);
      scene.syncUniforms();
    },
    volumeShift: () => volShift,
    setSegOpacity(o) {
      segLayerOpacity = Math.max(0, Math.min(1, o));
      const was = showSeg; showSeg = hasSeg && segLayerOpacity > 0.001;
      segLogic?.setGlobalOpacity(segLayerOpacity);
      if (was !== showSeg) rebuild(); else scene.syncUniforms();   // op0 is a uniform → re-pack in place
    },
    segOpacity: () => segLayerOpacity,
    setSegSmoothing(sigmaVoxels) {
      segSigma = Math.max(0, sigmaVoxels);
      segLogic?.setSmoothing(segSigma);
      scene.syncUniforms();   // σ=0 switches the field to cubes via a uniform
    },
    segSmoothing: () => segSigma,
    setSegmentOpacity(num, opacity) {
      const o = Math.max(0, Math.min(1, opacity));
      if (o >= 1) segOpacity.delete(num); else segOpacity.set(num, o);   // 1 is the default
      rebakeColorized();                                   // 2D slice overlay (palette alpha = opacity)
      segLogic?.setLabelOpacity(num, o);                   // 3D: per-segment shell opacity
      segLogic?.refineNow();                               // rebake attr + sdf in place (same field/texture)
    },
    setSegmentOpacities(entries) {
      // Batched: set every opacity, then rebake the colorized overlay + SDF attr ONCE. Isolate/Reset touch
      // all N segments; calling setSegmentOpacity per segment would rebake the whole volume N times.
      for (const [num, opacity] of entries) {
        const o = Math.max(0, Math.min(1, opacity));
        if (o >= 1) segOpacity.delete(num); else segOpacity.set(num, o);
        segLogic?.setLabelOpacity(num, o);
      }
      rebakeColorized();
      segLogic?.refineNow();
    },
    segmentOpacity: (num) => opacityOf(num),
    setSegmentVisible(num, visible) { this.setSegmentOpacity(num, visible ? 1 : 0); },
    isSegmentVisible: (num) => opacityOf(num) > 0,
    setRoiEnabled(on) { roiEnabled = on; rebuild(); },
    setRoiVisible(on) { roiVisible = on; rebuild(); },
    roiEnabled: () => roiEnabled,
    roiVisible: () => roiVisible,
    setExtraFields(fields: Field[]) { extraFields = fields; rebuild(); },
    reclip() { if (roiEnabled) scene.setClipBox(roi.lo(), roi.hi()); else scene.clearClip(); scene.syncUniforms(); },
    ready() { return segLogic?.ready() ?? Promise.resolve(); },
    destroy() { segLogic?.destroy(); editable?.destroy(); },
  };
}
