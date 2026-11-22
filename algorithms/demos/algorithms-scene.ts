// Multi-label demo scene: the layered `algorithms/` + `logic/` + `render/` proof, headless-capable
// (same builder runs under Deno render-to-PNG and in the browser). EditableSegmentation (algorithms)
// owns the master labelmap; SegmentationLogic (logic) glues it to a colorized surface (render); the
// demo composes all three. Each poke/stroke gets a DISTINCT label id + colour, so a complex labelmap
// renders with per-label colours and colour seams where different-label neighbours meet.
//
// This file is the composition/app layer, so it may import all three engines; the engines themselves
// stay independent (algorithms ⊥ render, glued only by logic).
import type { Gpu } from "../../render/device.ts";
import { SceneRenderer } from "../../render/scene-renderer.ts";
import type { Vec3 } from "../../render/mat4.ts";
import { EditableSegmentation } from "../editable-segmentation.ts";
import { PaintEffect } from "../effects/paint.ts";
import { SegEditDriver } from "../seg-edit-driver.ts";
import { SegmentationLogic, type SegmentRenderMode } from "../../logic/segmentation-logic.ts";

// A distinct, well-separated colour per label (cycled past the 12th).
const LABEL_COLORS: [number, number, number][] = [
  [0.30, 0.85, 0.55], [0.35, 0.65, 0.95], [0.95, 0.60, 0.30], [0.90, 0.35, 0.45],
  [0.70, 0.45, 0.95], [0.35, 0.85, 0.90], [0.95, 0.85, 0.35], [0.95, 0.50, 0.80],
  [0.55, 0.80, 0.35], [0.50, 0.55, 0.90], [0.90, 0.70, 0.50], [0.80, 0.80, 0.85],
];

export interface AlgorithmsScene {
  scene: SceneRenderer;
  seg: EditableSegmentation;
  paint: PaintEffect;
  driver: SegEditDriver;      // consumes SegEdit ops (A-1); each unique segmentId → a new coloured label
  center: Vec3;
  radius: number;
  dims: Vec3;
  /** Stamp a sphere dab of a NEW coloured label through the shared buffer. */
  poke(centerRAS: Vec3, radiusMm: number): void;
  /** Called after any edit (post-rebake) so the app redraws. Persists across render-mode swaps. */
  onRedraw(cb: () => void): void;
  /** Swap the render path (label / sdf / surface) live, preserving the painted segmentation + colours. */
  setRenderMode(mode: SegmentRenderMode): void;
  renderMode(): SegmentRenderMode;
  /** Force the settle-refine now (JFA+2 + seam blend) — for tests / thumbnails. */
  refine(): void;
  /** Set every label's opacity (0..1) — 1 = opaque surfaces, <1 = translucent surface models (see
   *  through outer segments to inner ones). Persists across render-mode swaps. */
  setAllOpacity(opacity: number): void;
  allOpacity(): number;
  /** Assign each segment a RANDOM opacity + random surface/volume shading, so the options are visible
   *  at a glance. Persists across render-mode swaps. `shading: false` keeps every segment a surface
   *  (the compare page: the other renderer has no volume look). */
  randomizeLook(opts?: { shading?: boolean }): void;
  /** Reset every segment to opaque surface shading. */
  resetLook(): void;
  /** Smoothing σ in voxels, for both renderers in compare mode. */
  setSmoothing(sigmaVoxels: number): void;
  smoothing(): number;
  /** Boundary mode of the SegmentField (sdf) renderer: "outer" shell or "all" label changes. */
  setBoundaryMode(m: "outer" | "all"): void;
  boundaryMode(): "outer" | "all";
  /** Paint a chain of voxels (label-grid ijk, each next to the one before) as a NEW label: a stroke
   *  exactly one voxel wide. Returns the label. */
  paintVoxels(ijk: Vec3[], key?: string): number;
  /** One-voxel test features, each its own label: a sheet, a diagonal line, a single voxel, a 2×2
   *  rod, one slab pair with a one-voxel gap and one with two, and a sheet and a line painted INTO the
   *  seed sphere. */
  paintThinSet(): void;
  /** Compare mode (opts.compare): the per-segment labelmap surface renderer of Slicer/Slicer#9570
   *  (SegmentationLogic renderMode "label") over the SAME segmentation, in a scene of its own; the
   *  main scene then starts on the previous renderer ("sdf"). */
  sceneNew?: SceneRenderer;
  surface?: SegmentationLogic;
}

/** The voxels of a straight line between two label-grid points, each next to the one before (26-connected). */
export function voxelLine(a: Vec3, b: Vec3): Vec3[] {
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2]))));
  const out: Vec3[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const v: Vec3 = [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
    const last = out[out.length - 1];
    if (!last || last[0] !== v[0] || last[1] !== v[1] || last[2] !== v[2]) out.push(v);
  }
  return out;
}

export function buildAlgorithmsScene(gpu: Gpu, format?: GPUTextureFormat, opts: { refineDelayMs?: number; compare?: boolean } = {}): AlgorithmsScene {
  const dims: Vec3 = [96, 96, 96];
  const sp = 2; // 2 mm isotropic
  // Row-major voxel-center → RAS: 2 mm spacing, centred so voxel (48,48,48) → RAS origin.
  const ijkToRAS = [sp, 0, 0, -96, 0, sp, 0, -96, 0, 0, sp, -96, 0, 0, 0, 1];

  const seg = new EditableSegmentation(gpu.device, dims, { ijkToRAS });
  const paint = new PaintEffect(seg);

  // Label allocation: each unique key (a stroke's segmentId, or a poke) → a fresh id + colour. Colours
  // are remembered so they survive a render-mode swap (which rebuilds the logic).
  const keyToId = new Map<string, number>();
  const labelColors: Array<[number, [number, number, number]]> = [];
  // Per-label look (opacity + surface/volume shading), remembered so it survives a render-mode swap.
  const labelLook = new Map<number, { op: number; shading: "surface" | "volume" }>();
  let nextId = 1;
  const applyLook = (id: number) => {
    const lk = labelLook.get(id)!;
    logic.setLabelOpacity(id, lk.op); logic.setLabelShading(id, lk.shading);
    surface?.setLabelOpacity(id, lk.op);
  };
  const allocId = (key: string): number => {
    let id = keyToId.get(key);
    if (id !== undefined) return id;
    id = nextId++;
    const rgb = LABEL_COLORS[(id - 1) % LABEL_COLORS.length];
    keyToId.set(key, id);
    labelColors.push([id, rgb]);
    labelLook.set(id, { op: 1, shading: "surface" });
    logic.setLabelColor(id, rgb); surface?.setLabelColor(id, rgb); applyLook(id);
    return id;
  };

  const scene = new SceneRenderer(gpu, format);
  let sigma = 1.0;
  let boundary: "outer" | "all" = "outer";
  let surface: SegmentationLogic | undefined;   // compare mode only (below)
  let sceneNew: SceneRenderer | undefined;

  // The render path is swappable (label = Slicer #9570 per-segment surfaces, the default; sdf = the
  // previous JfaSdfBaker solid; surface = Gaussian gradient-opacity). A swap rebuilds the SegmentationLogic over the SAME master (content preserved) and
  // rebuilds the scene fields; the label colours are replayed so they persist. setBackground must
  // FOLLOW scene.build (build re-creates the uniform buffer), so it's re-applied inside makeLogic.
  const redrawCbs: Array<() => void> = [];
  let mode: SegmentRenderMode = opts.compare ? "sdf" : "label";
  let logic!: SegmentationLogic;
  let allOpacity = 1;
  const makeLogic = () => {
    logic = new SegmentationLogic(gpu.device, seg, { renderMode: mode, opacity: 1.0, sigmaVoxels: sigma, boundaryMode: boundary, refineDelayMs: opts.refineDelayMs });
    for (const [id, rgb] of labelColors) { logic.setLabelColor(id, rgb); applyLook(id); }   // persist colours + look across swaps
    // syncUniforms first: a smoothing change moves the field's skip margin (a uniform), and the
    // redraw callback renders its first frame synchronously.
    logic.onRedraw(() => { scene.syncUniforms(); for (const cb of redrawCbs) cb(); });
    scene.build([logic.field()]);
    scene.setBackground(0.05, 0.06, 0.09);
  };
  makeLogic();

  // Compare mode: the second renderer reads the same master labelmap and gets the same colours and
  // opacities, so the two views differ only in how they turn labels into surfaces.
  if (opts.compare) {
    surface = new SegmentationLogic(gpu.device, seg, { renderMode: "label", opacity: 1.0, sigmaVoxels: sigma });
    sceneNew = new SceneRenderer(gpu, format);
    sceneNew.build([surface.field()]);
    sceneNew.setBackground(0.05, 0.06, 0.09);
    const sn = sceneNew;
    surface.onRedraw(() => { sn.syncUniforms(); for (const cb of redrawCbs) cb(); });
  }

  // Each unique segmentId in the SegEdit stream → a new coloured label.
  const driver = new SegEditDriver(seg, { labelForSegment: (segId) => allocId(segId) });

  // Seed an initial sphere (id 1) via the CPU load path (proves loadLabelmap): ~15-voxel radius at centre.
  allocId("seed");   // → id 1, first colour
  const [nx, ny, nz] = dims;
  const lab = new Uint8Array(nx * ny * nz);
  const c = [48, 48, 48], rv = 15;
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const dx = x - c[0], dy = y - c[1], dz = z - c[2];
    if (dx * dx + dy * dy + dz * dz <= rv * rv) lab[(z * ny + y) * nx + x] = 1;
  }
  seg.loadLabelmap(lab);

  const center: Vec3 = [0, 0, 0];
  const radius = Math.hypot(96, 96, 96); // half-extent of the grid in mm
  let pokeN = 0;
  let voxN = 0;

  const toRAS = (v: Vec3): Vec3 => [
    ijkToRAS[0] * v[0] + ijkToRAS[1] * v[1] + ijkToRAS[2] * v[2] + ijkToRAS[3],
    ijkToRAS[4] * v[0] + ijkToRAS[5] * v[1] + ijkToRAS[6] * v[2] + ijkToRAS[7],
    ijkToRAS[8] * v[0] + ijkToRAS[9] * v[1] + ijkToRAS[10] * v[2] + ijkToRAS[11],
  ];
  // A brush of a fifth of a voxel through voxel centres paints exactly the voxels it passes: the
  // capsule between two neighbouring centres comes no nearer than 0.7 voxel to any other centre.
  const paintVoxels = (ijk: Vec3[], key?: string): number => {
    const id = allocId(key ?? `voxels_${voxN++}`);
    if (ijk.length) paint.stampStroke(ijk.map(toRAS), { radiusMm: 0.2 * sp, id, mode: "add" });
    return id;
  };
  /** Write a box of one label (label-grid ijk), without notifying; `keep(x,y,z)` false leaves 0 there. */
  const writeBox = (id: number, lo: Vec3, size: Vec3, keep: (x: number, y: number, z: number) => boolean = () => true) => {
    const data = new Uint32Array(size[0] * size[1] * size[2]);
    for (let z = 0; z < size[2]; z++) for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      if (keep(x, y, z)) data[(z * size[1] + y) * size[0] + x] = id;
    }
    seg.writeLabelRegion(data, lo, size);
  };

  return {
    scene, seg, paint, driver, center, radius, dims, sceneNew, surface,
    paintVoxels,
    paintThinSet() {
      // Away from the seed sphere (voxels 33..63 on each axis) except the two painted INTO it.
      writeBox(allocId(`thin_sheet_${voxN}`), [8, 8, 20], [20, 20, 1]);                                     // sheet, one voxel thick
      writeBox(allocId(`thin_rod_${voxN}`), [84, 50, 30], [2, 2, 30]);                                      // 2×2 rod
      writeBox(allocId(`thin_gap1_${voxN}`), [10, 70, 70], [14, 14, 7], (_x, _y, z) => z !== 3);            // two slabs, a one-voxel gap
      writeBox(allocId(`thin_gap2_${voxN}`), [30, 70, 70], [14, 14, 8], (_x, _y, z) => z !== 3 && z !== 4); // two slabs, a two-voxel gap
      writeBox(allocId(`thin_inner_sheet_${voxN}`), [48, 38, 38], [1, 21, 21]);                              // a sheet through the sphere
      seg.markDirty();
      paintVoxels(voxelLine([70, 10, 10], [88, 28, 22]), `thin_line_${voxN}`);                               // a diagonal line
      paintVoxels([[80, 80, 20]], `thin_dot_${voxN}`);                                                       // a single voxel
      paintVoxels(voxelLine([36, 44, 40], [60, 52, 56]), `thin_inner_line_${voxN}`);                         // a line through the sphere
      voxN++;
    },
    poke(centerRAS, radiusMm) { paint.stampStroke([centerRAS], { radiusMm, id: allocId(`poke_${pokeN++}`), mode: "add" }); },
    onRedraw(cb) { redrawCbs.push(cb); },
    setRenderMode(m) {
      if (m === mode) return;
      logic.destroy();          // unsubscribes its onDirty + frees GPU textures
      mode = m;
      makeLogic();              // new logic over the SAME master (content + colours preserved) + rebuild scene
      for (const cb of redrawCbs) cb();
    },
    renderMode: () => mode,
    refine() { logic.refineNow(); },
    setAllOpacity(op) {
      allOpacity = op;
      for (const [id] of labelColors) { labelLook.get(id)!.op = op; applyLook(id); }
      logic.refineNow();   // rebakes attr + redraws
      surface?.refineNow();   // a palette write (a bake only if a segment was shown or hidden)
    },
    allOpacity: () => allOpacity,
    randomizeLook(o) {
      const shading = o?.shading ?? true;
      for (const [id] of labelColors) {
        const lk = { op: 0.3 + Math.random() * 0.7, shading: (shading && Math.random() < 0.5 ? "volume" : "surface") as "surface" | "volume" };
        labelLook.set(id, lk); applyLook(id);
      }
      logic.refineNow();   // rebakes attr (opacity + shading) + redraws
      surface?.refineNow();
    },
    resetLook() {
      allOpacity = 1;
      for (const [id] of labelColors) { labelLook.set(id, { op: 1, shading: "surface" }); applyLook(id); }
      logic.refineNow();
      surface?.refineNow();
    },
    setSmoothing(s) {
      sigma = Math.max(0, s);
      logic.setSmoothing(sigma);
      surface?.setSmoothing(sigma);
    },
    smoothing: () => sigma,
    setBoundaryMode(m) {
      if (m === boundary) return;
      boundary = m;
      if (mode !== "sdf") return;   // the Gaussian path has no boundary mode; it applies on the next swap back
      logic.destroy();
      makeLogic();
      for (const cb of redrawCbs) cb();
    },
    boundaryMode: () => boundary,
  };
}
