// SegmentationLogic — the LOGIC layer that glues an editable segmentation (algorithms/) to the
// renderer (render/), so neither engine imports the other (docs/ALGORITHMS.md). Slicer-idiomatic
// naming: a "Logic" mediates between model/data and its display, exactly as a vtkSlicerModuleLogic
// wires MRML to displayable managers.
//
//   EditableSegmentation.masterTexture()  (r32uint, algorithms/, effects write)
//        │
//        ├─ renderMode "label"   : LabelSurfaceBaker → LabelSurfaceField (DEFAULT): the per-segment
//        │                         surfaces of Slicer/Slicer#9570 — a face-seeded signed distance
//        │                         smoothed by twicing (one-voxel sheets and gaps survive), a segment
//        │                         per point from baked shares, walls between touching segments, and
//        │                         colour + opacity in a palette texture (an opacity change is a 1 KB
//        │                         write; only showing/hiding a segment re-bakes).            [render/]
//        ├─ renderMode "sdf"     : JfaSdfBaker → colorized signed-distance (rgba16float: rgb=label
//        │                         colour, a=signed mm) + an attr texture whose .b is the BAND-
//        │                         LIMITED label field (G_σ * indicator) → SegmentField mode "sdf":
//        │                         the surface is that field's 0.5 level set, rendered as a solid
//        │                         (clip planes cut a face, not a hole).                     [render/]
//        └─ renderMode "surface" : ColorizeBaker (σ Gaussian) → rgb=label colour, a=presence →
//                                   SegmentField "surface" (gradient-opacity, multi-label).  [render/]
//
// A per-label PALETTE (label id → colour) makes both paths multi-label: one merged surface shows each
// region in its own colour, with a colour seam where different-label neighbours meet. It subscribes to
// EditableSegmentation.onDirty: every edit re-derives the render texture in place (identity stable →
// bind group stays valid, no rebuild, no flash), then notifies listeners. This is the ONLY module
// that depends on both `algorithms/` and `render/`.

import { EditableSegmentation } from "../algorithms/editable-segmentation.ts";
import { ColorizeBaker } from "../render/bake.ts";
import { JfaSdfBaker } from "../render/sdf-bake.ts";
import { type Field, SegmentField } from "../render/fields.ts";
import { LABEL_SURFACE_MAX_DIM, type LabelSurfaceBakeOpts, LabelSurfaceBaker } from "../render/label-surface-bake.ts";
import { LabelSurfaceField } from "../render/label-surface-field.ts";
import type { ProgressFn } from "../render/progress.ts";

export type SegmentRenderMode = "label" | "sdf" | "surface";

/** Live options of the "label" renderer (uniforms only; the caller syncs the scene). */
export interface LabelSurfaceRenderOpts {
  walls: boolean;                             // walls between touching segments
  bothFaces: boolean;                         // see-through meets opaque: draw both faces (Slicer) or the opaque one only (Albula)
  seamPx: number;                             // colour transition at a seam on the outer surface, pixels
}

export interface SegmentationLogicOpts {
  /** label = Slicer #9570 per-segment surfaces (default); sdf = the JfaSdfBaker solid; surface =
   *  Gaussian gradient-opacity. "label" falls back to "sdf" for a grid over 1018 voxels on a side. */
  renderMode?: SegmentRenderMode;
  sigmaVoxels?: number;                       // smoothing σ in voxels (label/sdf: surface smoothing; surface: presence Gaussian; default 1.0)
  bandMm?: number;                            // shell half-thickness (sdf mode; default = 1 voxel)
  color?: [number, number, number];           // colour for label 1 (single-label convenience; use setLabelColor for more)
  opacity?: number;                           // segment 3D opacity (default 1)
  refineDelayMs?: number;                     // debounce before the settle-refine (capability-tuned; default 180)
  boundaryMode?: "outer" | "all";             // sdf only (label always has walls): "outer" = shell only at segment↔background (default; crisp separated segments). "all" = shell at ANY label change (multi-material interface field) so EMBEDDED/NESTED labels surface too — islands within islands — without one SDF per segment.
  clippable?: boolean;                        // let scene clip boxes crop the shell (default false — Slicer's ROI crops the volume, not the segmentation; spine-compare's extent control opts in)
  /** Let rebakeShellRegion() re-flood only the changed box instead of the whole grid. Fast (~17 ms
   *  against ~70 ms at a typical grid) but NOT exact: after a run of patches the result still drifts
   *  a few per cent from a full re-flood, reproducibly but not explicably — see
   *  examples/spine/test/level-step-equivalence.ts. Off by default: a view whose job is to show
   *  whether two segmentations differ cannot afford to be approximately right about either. Opt in
   *  for live editing, where the next stroke corrects it anyway. */
  regionReflood?: boolean;
  /** label mode: the spacing (mm, per axis) of the image the labelmap was resampled FROM. σ is then in
   *  voxels of ITS largest spacing and gaps are filled as on ITS grid, as Slicer does (see
   *  LabelSurfaceBakeOpts.sourceSpacingMm) — without it a thick-slice CT resampled to a finer isotropic
   *  grid keeps its slice terraces. Default: the labelmap's own spacing. */
  sourceSpacingMm?: [number, number, number];
  /** label mode: the bake choices other than σ (outer surface, deepest voxel, gap fill, thin rule). */
  labelBake?: Partial<Omit<LabelSurfaceBakeOpts, "sigmaVoxels">>;
  /** label mode: walls, both faces, seam width. */
  labelRender?: Partial<LabelSurfaceRenderOpts>;
  /** label mode: told as each bake's stages finish on the GPU ({msg, frac}; see LabelSurfaceBaker.bake).
   *  Also settable later as `logic.onProgress` — e.g. listen for the first bake only. */
  onProgress?: ProgressFn;
}

function invertAffine(m: number[]): number[] {
  const r = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const det = r[0] * (r[4] * r[8] - r[5] * r[7]) - r[1] * (r[3] * r[8] - r[5] * r[6]) + r[2] * (r[3] * r[7] - r[4] * r[6]);
  const i = [
    (r[4] * r[8] - r[5] * r[7]) / det, (r[2] * r[7] - r[1] * r[8]) / det, (r[1] * r[5] - r[2] * r[4]) / det,
    (r[5] * r[6] - r[3] * r[8]) / det, (r[0] * r[8] - r[2] * r[6]) / det, (r[2] * r[3] - r[0] * r[5]) / det,
    (r[3] * r[7] - r[4] * r[6]) / det, (r[1] * r[6] - r[0] * r[7]) / det, (r[0] * r[4] - r[1] * r[3]) / det,
  ];
  const t = [m[3], m[7], m[11]];
  return [
    i[0], i[1], i[2], -(i[0] * t[0] + i[1] * t[1] + i[2] * t[2]),
    i[3], i[4], i[5], -(i[3] * t[0] + i[4] * t[1] + i[5] * t[2]),
    i[6], i[7], i[8], -(i[6] * t[0] + i[7] * t[1] + i[8] * t[2]),
    0, 0, 0, 1,
  ];
}

export class SegmentationLogic {
  readonly renderMode: SegmentRenderMode;
  private clippable: boolean;
  private lsb?: LabelSurfaceBaker;             // label path
  private lsf?: LabelSurfaceField;
  private lsRender: LabelSurfaceRenderOpts = { walls: true, bothFaces: true, seamPx: 1 };
  private visibilityDirty = false;             // label: a segment was shown or hidden since the last bake
  private labelsDirty = false;                 // label: the labelmap was edited since the last bake
  private bakePending = false;                 // label: a bake is queued for the end of this task
  /** label mode: GPU time of the last bake, ms (to queue completion; 0 until the first one lands). */
  lastBakeMs = 0;
  /** label mode: progress of each bake as the GPU works through it (undefined = no reports). */
  onProgress?: ProgressFn;
  private bakeDone: Promise<void> = Promise.resolve();   // GPU completion of the latest bake
  private sdf?: JfaSdfBaker;                   // sdf path
  private baker?: ColorizeBaker;               // surface path
  private presenceTex?: GPUTexture;
  private sigma: number;
  private bandMm?: number;
  private opacity: number;
  private palette = new Float32Array(256 * 4);      // label id → (r,g,b, opacity); shared by both paths
  private modePalette = new Float32Array(256 * 4);  // label id → (.x = shading mode: 0 surface / 1 volume) — sdf only
  private segField?: SegmentField;
  private device: GPUDevice;
  private redrawCbs: Array<() => void> = [];
  private unsubDirty: () => void;
  private refineTimer?: ReturnType<typeof setTimeout>;
  private refineDelayMs: number;             // quiescence before the settle-refine (sdf mode; capability-tuned)
  private boundaryMode: "outer" | "all";
  private regionReflood: boolean;

  constructor(device: GPUDevice, private seg: EditableSegmentation, opts: SegmentationLogicOpts = {}) {
    this.device = device;
    let mode: SegmentRenderMode = opts.renderMode ?? "label";
    if (mode === "label" && seg.dims.some((d) => d + 6 > LABEL_SURFACE_MAX_DIM)) {
      console.warn(`SegmentationLogic: ${seg.dims.join("×")} is too large for the label renderer; using sdf`);
      mode = "sdf";
    }
    this.renderMode = mode;
    this.sigma = opts.sigmaVoxels ?? 1.0;
    this.bandMm = opts.bandMm;
    this.opacity = opts.opacity ?? 1.0;
    this.refineDelayMs = opts.refineDelayMs ?? 180;
    this.boundaryMode = opts.boundaryMode ?? "outer";
    this.clippable = opts.clippable ?? false;
    this.regionReflood = opts.regionReflood ?? false;
    this.lsRender = { ...this.lsRender, ...opts.labelRender };
    this.onProgress = opts.onProgress;

    if (this.renderMode === "label") {
      this.lsb = new LabelSurfaceBaker(device, seg.masterTexture(), seg.dims, seg.ijkToRAS,
        { ...opts.labelBake, sigmaVoxels: this.sigma, sourceSpacingMm: opts.sourceSpacingMm });
      this.setLabelColor(1, opts.color ?? [0.30, 0.85, 0.55]);
      // The first bake waits for the end of the task like an edit does: a caller nearly always loads
      // its labelmap (and colours) next, and baking the empty grid first only queued a second full
      // bake on the GPU ahead of the one that matters.
      this.labelsDirty = true;
      this.scheduleLabelBake();
      // Edits arrive in bursts (a test set writes several features, a stroke several segments in one
      // task): bake once at the end of the task, not once per edit.
      this.unsubDirty = seg.onDirty(() => { this.labelsDirty = true; this.scheduleLabelBake(); });
      return;
    }
    this.setLabelColor(1, opts.color ?? [0.30, 0.85, 0.55]);   // single-label convenience default

    if (this.renderMode === "sdf") {
      this.sdf = new JfaSdfBaker(device, seg.masterTexture(), seg.dims, seg.ijkToRAS, this.sigma, 2, this.boundaryMode);
    } else {
      this.baker = new ColorizeBaker(device, seg.masterTexture(), seg.dims);
      this.presenceTex = this.baker.output();
    }

    this.rebake();
    this.scheduleRefine();   // the initial content is static → refine shortly
    // Two-phase (sdf): every edit does a FAST bake for live feedback, then a settle-refine (JFA+2,
    // tighter distance blur, colour-seam blur) after quiescence, so a static labelmap renders crisp
    // and cheap while orbiting. Surface mode has no refine (ColorizeBaker is already fast+smooth).
    this.unsubDirty = seg.onDirty(() => { this.rebake(); for (const cb of this.redrawCbs) cb(); this.scheduleRefine(); });
  }

  private notify() { for (const cb of this.redrawCbs) cb(); }

  /** label: bake at the end of this task (coalesces a burst of edits into one bake). */
  private scheduleLabelBake() {
    if (this.bakePending) return;
    this.bakePending = true;
    queueMicrotask(() => { this.bakePending = false; if (this.labelsDirty) { this.bakeLabels(); this.notify(); } });
  }

  /** label: one full bake (palette included), timed to queue completion. */
  private bakeLabels() {
    const t0 = performance.now();
    this.bakeDone = this.lsb!.bake(this.onProgress);
    this.visibilityDirty = false;
    this.labelsDirty = false;
    this.bakeDone.then(() => { this.lastBakeMs = performance.now() - t0; });
  }

  /** Resolves when the GPU has finished the latest bake — including one still queued for the end
   *  of this task — i.e. when field() shows the current labelmap. For a loader that wants to say
   *  "ready" when the surfaces are actually there, not when their work was merely submitted. */
  async ready(): Promise<void> {
    await Promise.resolve();   // a bake scheduled for the end of this task has started by now
    if (!this.lsb) return this.device.queue.onSubmittedWorkDone();
    return this.bakeDone;
  }

  /** Assign a display colour to a label id (0..255). Keeps the current opacity (defaults to 1 =
   *  opaque). Takes effect on the next rebake (label mode: refineNow(), a palette write). */
  setLabelColor(id: number, rgb: [number, number, number]) {
    if (id < 1 || id > 255) return;
    if (this.lsb) {
      const first = this.lsb.labelOpacity(id) === 0;   // as the sdf palette: an unshown label becomes opaque
      if (this.lsb.setLabel(id, rgb, first ? 1 : null)) this.visibilityDirty = true;
      return;
    }
    const o = id * 4;
    this.palette[o] = rgb[0]; this.palette[o + 1] = rgb[1]; this.palette[o + 2] = rgb[2];
    if (this.palette[o + 3] === 0) this.palette[o + 3] = 1;   // first definition → opaque
  }

  /** Per-segment opacity (0 = hidden, 1 = opaque) — palette alpha. Enables translucent surface-model
   *  rendering (see through outer segments to inner ones). Rebake/refine to apply. */
  setLabelOpacity(id: number, opacity: number) {
    if (id < 1 || id > 255) return;
    if (this.lsb) {
      if (this.lsb.setLabel(id, null, opacity)) this.visibilityDirty = true;
      return;
    }
    this.palette[id * 4 + 3] = Math.max(0, Math.min(1, opacity));
  }

  /** Per-segment shading (sdf mode): "surface" = crisp SDF shell (surface model), "volume" = DVR fill
   *  of the interior (translucent cloud). Rebake/refine to apply. The label renderer draws every
   *  segment as a surface and ignores this. */
  setLabelShading(id: number, shading: "surface" | "volume") {
    if (id < 1 || id > 255) return;
    this.modePalette[id * 4] = shading === "volume" ? 1 : 0;
  }

  /** Re-derive the render texture from the current master + palette (FAST, in place). */
  private rebake() {
    if (this.sdf) { this.sdf.setPalette(this.palette); this.sdf.setModePalette(this.modePalette); this.sdf.bake(); }
    else this.baker!.bakeInto(this.presenceTex!, this.palette, this.sigma);
  }

  /** Schedule the settle-refine after quiescence (debounced; sdf mode only). */
  private scheduleRefine() {
    if (!this.sdf) return;
    if (this.refineTimer !== undefined) clearTimeout(this.refineTimer);
    this.refineTimer = setTimeout(() => { this.refineTimer = undefined; this.refineNow(); }, this.refineDelayMs);
  }

  /** Run the settle-refine now (JFA+2 + tighter distance blur + colour-seam blur), then redraw.
   *  Public so a test — or an app that knows the edit is done — can force the high-quality bake. */
  refineNow() {
    if (this.lsb) {
      // label: apply palette changes — a bake only if a segment was shown or hidden (or an edit is still
      // queued), else a 1 KB palette write.
      if (this.visibilityDirty || this.labelsDirty) this.bakeLabels(); else this.lsb.flushPalette();
      this.notify();
      return;
    }
    if (this.refineTimer !== undefined) { clearTimeout(this.refineTimer); this.refineTimer = undefined; }
    if (this.sdf) { this.sdf.setPalette(this.palette); this.sdf.setModePalette(this.modePalette); this.sdf.refine(); for (const cb of this.redrawCbs) cb(); }
  }

  /** FAST per-segment opacity refresh: attr-only rebake (no JFA re-sweep) — for visibility
   *  toggles where the labelmap and colours are unchanged.
   *
   *  With `regionRAS` (the bbox of the labels whose opacity changed): the finalize AND the
   *  seam blur run region-limited in one shot — full settled quality lands immediately, no
   *  two-phase. Without it: full-volume fast pass + a debounced full-volume seam blur. */
  /** RAS bbox → padded-SDF-grid ijk bbox with an M-voxel HALO.
   *
   *  The halo is not just room for the shell band and the blur radii. A region re-flood reuses the
   *  previous flood's seeds outside the box, and a seed OUTSIDE the box that pointed at a surface
   *  just DELETED inside it is stale — a voxel in the box that taps it inherits a phantom surface
   *  that is no longer there. Re-initialising over a wide halo rebuilds those seeds, so the halo has
   *  to be at least as wide as the spacing to the next real structure (~15-20 mm between vertebrae);
   *  at 8 voxels it was not, and one arrow step left a sliver of the hidden level on screen. The box
   *  is still a few per cent of the grid, so this costs essentially nothing (measured: a level step
   *  stays ~14 ms against ~390 ms for a full rebake). */
  private static readonly HALO = 32;          // voxels of re-initialised ring around a region patch
  /** Largest JFA step a region patch may use: capped so a tap (reach = 2·step - 1) stays inside the
   *  halo this patch re-seeded, and can never read a seed left over from an older bake. */
  private static haloMaxStep(): number { return 1 << Math.floor(Math.log2((SegmentationLogic.HALO + 1) / 2)); }
  private regionToIjk(regionRAS: { lo: [number, number, number]; hi: [number, number, number] }, M = SegmentationLogic.HALO) {
    const inv = invertAffine(this.sdf!.sdfIjkToRAS());
    const lo: [number, number, number] = [Infinity, Infinity, Infinity];
    const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const x of [regionRAS.lo[0], regionRAS.hi[0]]) for (const y of [regionRAS.lo[1], regionRAS.hi[1]]) for (const z of [regionRAS.lo[2], regionRAS.hi[2]]) {
      const i = inv[0] * x + inv[1] * y + inv[2] * z + inv[3];
      const j = inv[4] * x + inv[5] * y + inv[6] * z + inv[7];
      const k = inv[8] * x + inv[9] * y + inv[10] * z + inv[11];
      lo[0] = Math.min(lo[0], i); lo[1] = Math.min(lo[1], j); lo[2] = Math.min(lo[2], k);
      hi[0] = Math.max(hi[0], i); hi[1] = Math.max(hi[1], j); hi[2] = Math.max(hi[2], k);
    }
    return {
      lo: [Math.floor(lo[0]) - M, Math.floor(lo[1]) - M, Math.floor(lo[2]) - M] as [number, number, number],
      hi: [Math.ceil(hi[0]) + M, Math.ceil(hi[1]) + M, Math.ceil(hi[2]) + M] as [number, number, number],
    };
  }

  /** REGION-LIMITED settle-refine after a labelmap edit confined to `regionRAS` (e.g. a
   *  per-vertebra visibility flip written via EditableSegmentation.writeLabelRegion): the full
   *  refine quality — JFA re-flood, finalize, seam blurs — over just the region, immediately.
   *  Small regions bake in ~ms, so stepping through per-label visibility stays real-time. */
  rebakeShellRegion(regionRAS: { lo: [number, number, number]; hi: [number, number, number] }) {
    if (this.lsb) { this.bakeLabels(); this.notify(); return; }   // label: no partial bake (yet)
    if (!this.sdf) { this.rebake(); return; }
    const region = this.regionToIjk(regionRAS);
    // A PATCH HAS TO BE SMALL ENOUGH FOR THE FLOOD TO FILL IT. Capping the jump-flood at the halo
    // (so it can never read a seed an older bake left behind) also caps how far a seed can travel:
    // ~2·maxStep voxels. A voxel further than that from any seed ends up with none, its attributes
    // finalize to zero, and the shell reads seg_op = 0 there — so a box with a dead middle renders
    // as a BLACK BITE out of the surface, visible only from the directions whose rays cross it.
    //
    // Past the reach the only honest answer is to re-flood everything. In practice that is where
    // this lands for a vertebra-sized change: the labelmap write stays region-limited (cheap) and
    // the flood is full, ~148 ms against ~395 ms for reloading the whole labelmap and re-flooding.
    // The genuinely small patches this path was built for — a paint stroke — still take it.
    //
    // This bound is EMPIRICAL. It was arrived at by reproducing the artifact (level T4, camera at
    // azimuth 240°, elevation 0.35: 891 enclosed black px in 3761 lit, against 34 in 7252 for a full
    // rebake) and checking it away again, not by deriving when a partial flood is safe.
    const core = this.regionToIjk(regionRAS, 0);   // the CHANGED extent, without the halo
    const reach = 2 * SegmentationLogic.haloMaxStep();
    if (!this.regionReflood || [0, 1, 2].some((d) => core.hi[d] - core.lo[d] > reach)) { this.refineNow(); return; }
    if (this.refineTimer !== undefined) { clearTimeout(this.refineTimer); this.refineTimer = undefined; }
    this.sdf.setPalette(this.palette);
    this.sdf.setModePalette(this.modePalette);
    this.sdf.refineRegion(region, SegmentationLogic.haloMaxStep());
    for (const cb of this.redrawCbs) cb();
  }

  refreshOpacity(regionRAS?: { lo: [number, number, number]; hi: [number, number, number] }) {
    if (this.lsb) { this.refineNow(); return; }
    if (!this.sdf) { this.rebake(); return; }
    this.sdf.setPalette(this.palette);
    if (regionRAS) {
      this.sdf.rebakeAttr(true, this.regionToIjk(regionRAS));   // finalize + seam blur, region-limited: settled instantly
      for (const cb of this.redrawCbs) cb();
      return;
    }
    // Full-volume: finalize + blur in one shot. The blur is not a settle step any more — attr.b IS
    // the geometry, so deferring it would snap every segment back to the voxel staircase for 600 ms
    // on each visibility toggle, and re-blurring an already-blurred field would widen σ by √2.
    this.sdf.rebakeAttr(true);
    for (const cb of this.redrawCbs) cb();
  }

  /** The field to hand to the SceneRenderer once; edits update its textures in place. label mode: a
   *  LabelSurfaceField; otherwise a SegmentField whose colour comes from the texture (per-label) and
   *  whose uniform supplies the global opacity. */
  field(): Field {
    if (this.lsb) {
      if (!this.lsf) this.lsf = new LabelSurfaceField(this.lsb, { ...this.lsRender, opacity: this.opacity, clippable: this.clippable });
      return this.lsf;
    }
    if (!this.segField) {
      const tex = this.sdf ? this.sdf.sdfTexture() : this.presenceTex!;
      // sdf: a tight shell band (≈0.65 voxel) gives a crisp edge on the smooth SDF without under-
      // smoothing (which would re-facet). Kept above the ray-march step (~0.7·voxel) to avoid holes.
      const voxelMm = Math.min(...this.seg.spacingMm());
      // "all" (multi-material interface) mode uses a wider band: its distance is blurred for a smooth,
      // facet-free normal, which rounds the unsigned V-bottom up — a wider band keeps thin structures
      // from dropping out of the shell. "outer" stays tight (0.65 vox) for crisp separated surfaces.
      const interfaceMode = this.renderMode === "sdf" && this.boundaryMode === "all";
      const band = this.bandMm ?? (this.renderMode === "sdf" ? (interfaceMode ? 1.5 : 0.65) * voxelMm : undefined);
      // sdf textures live on the baker's PADDED grid (larger than the labelmap), so the field must use
      // the padded dims + ijkToRAS; the surface (presence) path stays on the label grid.
      const fdims = this.sdf ? this.sdf.sdfDims() : this.seg.dims;
      const fijk = this.sdf ? this.sdf.sdfIjkToRAS() : this.seg.ijkToRAS;
      this.segField = new SegmentField(tex, fdims, [1, 1, 1], {
        color: [1, 1, 1], opacity: this.opacity, ijkToRAS: fijk,
        mode: this.renderMode === "sdf" ? "sdf" : "surface", colorFromTexture: true, bandMm: band, clippable: this.clippable,
        attrTexture: this.sdf ? this.sdf.attrTexture() : undefined,   // per-segment opacity (sdf)
        interfaceMode,
      });
      this.segField.setVoxelMode(this.renderMode === "sdf" && this.sigma <= 0);   // smoothing may have been set first
      this.segField.setSmoothingVox(this.sigma);
    }
    return this.segField;
  }

  /** Live GLOBAL segmentation opacity (0..1) — the field-level multiplier over every segment's own
   *  opacity. Caller does scene.syncUniforms() + redraw. */
  setGlobalOpacity(o: number) { this.opacity = o; this.segField?.setOpacity(o); this.lsf?.setOpacity(o); }

  /** label mode: the bake options (σ, outer surface, deepest voxel, gap fill, thin rule). */
  bakeOptions(): LabelSurfaceBakeOpts | undefined { return this.lsb?.options(); }
  /** label mode: change bake options and re-bake. */
  setBakeOptions(o: Partial<LabelSurfaceBakeOpts>) {
    if (!this.lsb) return;
    if (o.sigmaVoxels !== undefined) this.sigma = Math.max(0, o.sigmaVoxels);
    this.lsb.setOptions(o); this.bakeLabels(); this.notify();
  }
  /** label mode: walls / both faces / seam width (uniforms; the caller syncs the scene on redraw). */
  renderOptions(): LabelSurfaceRenderOpts { return { ...this.lsRender }; }
  setRenderOptions(o: Partial<LabelSurfaceRenderOpts>) {
    this.lsRender = { ...this.lsRender, ...o };
    if (this.lsf) { this.lsf.setWalls(this.lsRender.walls); this.lsf.setBothFaces(this.lsRender.bothFaces); this.lsf.setSeamPx(this.lsRender.seamPx); }
    this.notify();
  }
  /** GPU bytes the render path holds, counting the master labelmap. */
  byteSize(): number {
    if (this.lsb) { const [x, y, z] = this.lsb.dims; return x * y * z * LabelSurfaceBaker.bytesPerVoxel(); }
    if (this.sdf) return this.sdf.byteSize();
    const [x, y, z] = this.seg.dims; return x * y * z * (8 + 4);
  }

  /** Surface smoothing, σ in VOXELS (0 = none) — the RECONSTRUCTION WIDTH of the band-limited label
   *  field. In sdf/outer mode the rendered surface is the 0.5 level set of p = G_σ * 1(label != 0):
   *  σ ≈ 0.5 is the grid's Nyquist limit, the most faithful rendition of the labels that is not
   *  aliased; below that it approaches the trilinear (voxel-faceted) reconstruction and at 0 it
   *  switches to literal cubes; above it the surface is deliberately modelled, trading ≈ σ²/2R of
   *  inward motion on convex features for smoothness. In interface ("all") mode σ still only blurs
   *  the shading distance. In surface (Gaussian presence) mode it is the presence-field Gaussian.
   *
   *  Re-bakes immediately (fast path, so a slider stays responsive) and schedules the settle
   *  refine, exactly as an edit does. */
  setSmoothing(sigmaVoxels: number) {
    if (this.lsb) { this.setBakeOptions({ sigmaVoxels }); return; }
    this.sigma = Math.max(0, sigmaVoxels);
    this.sdf?.setSmoothing(this.sigma);
    this.segField?.setSmoothingVox(this.sigma);   // skip-horizon margin (caller syncs uniforms)
    // σ=0 means "show me the labelmap", and for a labelmap that is CUBES. Band-limiting less does
    // not get there — at σ→0 the reconstruction tends to trilinear, whose 0.5 level set is the
    // marching-cubes blocky surface, not the voxel faces — so the bottom of the range switches the
    // field to per-voxel rendering instead (SegmentField.setVoxelMode): same ray-march, same field,
    // read without interpolation.
    this.segField?.setVoxelMode(this.renderMode === "sdf" && this.sigma <= 0);
    // NOT rebake(): σ does not enter the JFA distance field (only the band-limited attr.b), and
    // re-flooding would swap the refined distance for the fast bake's approximation — the colour
    // seams and skip horizon would shift slightly every time the control moved. resmooth()
    // re-derives the attributes from the same seeds and re-blurs them at the new σ.
    if (this.sdf) this.sdf.resmooth();
    else this.baker!.bakeInto(this.presenceTex!, this.palette, this.sigma);
    for (const cb of this.redrawCbs) cb();
  }
  smoothing(): number { return this.sigma; }

  /** Notified after every edit (post-rebake) so the app can redraw. */
  onRedraw(cb: () => void) { this.redrawCbs.push(cb); }

  destroy() {
    if (this.refineTimer !== undefined) clearTimeout(this.refineTimer);
    this.unsubDirty(); this.sdf?.destroy(); this.baker?.destroy(); this.presenceTex?.destroy(); this.lsb?.destroy();
  }
}
