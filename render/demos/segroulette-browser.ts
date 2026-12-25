// Browser entry for SlicerLive SEGRoulette: spin a random IDC series (CT/MR/PET +
// DICOM SEG), load it client-side with idc_tools (dcmjs in a worker, straight from the
// IDC public buckets), and render a 4-up — 3 MPR planes (grayscale + colored seg
// overlay) + a 3D view where the segmentation is the SegmentField `iso` band-shell
// (step-derived isosurface). The WebGPU-native replacement for the vtk.js roulette.
// Bundled to live/webgpu/segroulette.js (idc-worker.js sits next to it).
import { initDevice } from "../device.ts";
import { slicerDefaultOffset01 } from "../slice-renderer.ts";
import { SliceInteractor } from "../slice-interactor.ts";
import { buildSegrouletteScene, type SegrouletteScene } from "./segroulette-scene.ts";
import { SegBudget } from "../../logic/seg-budget.ts";
import { type Crosshair4up, mountCrosshair } from "./crosshair.ts";
import { attachCameraControls, framedCamera } from "./camera-control.ts";
import { attachSliceControls } from "./slice-control.ts";
import { attachDoubleClick, attachViewGrid } from "./view-grid.ts";
import { attachWidgetControls } from "./widget-control.ts";
import type { Box, HandleMeta } from "./roi-widget.ts";
import { mountAdaptive3d } from "./accum-loop.ts";
import { buildFontAtlas } from "../sdf-text.ts";
import { mountSegmentCards } from "../segment-cards.ts";
import { mountProbeCard, type ProbeCard } from "../probe-cards.ts";
import { sliceProjector } from "../slice-projector.ts";
import { installChrome, type VizControl } from "./sl-chrome.ts";
import { installIdcInfo } from "./idc-info.ts";
import { createMosaic } from "./mosaic.ts";
import { formatProgress, nextPaint, type Progress, subProgress } from "../progress.ts";
import { loadManifest, loadSeries, ohifViewerURL, spinRandom } from "../vendor/idc_tools/index.js";
import type { LoadResult, RouletteManifest, SeriesEntry } from "../vendor/idc_tools/types.js";
import type { Vec3 } from "../mat4.ts";

const MANIFEST = "../legacy/segroulette.json";   // reuse the existing roulette manifest (2MB, cache-busted)

// URL params for reproducible testing (reload the page to re-run a case, like the old SEGRoulette):
//   ?s=<segSeriesUUID>   load one specific SEG series (looked up in the manifest for its source+buckets)
//   ?col=<collection>    spin randomly but only within this IDC collection (e.g. ?col=nlst)
const PARAMS = new URLSearchParams(location.search);
const SEG_PARAM = PARAMS.get("s") || PARAMS.get("seg") || "";
const COL_PARAM = PARAMS.get("col") || "";
let cachedManifest: RouletteManifest | null = null;

const status = (msg: string, err = false) => {
  const el = document.getElementById("status");
  if (el) { el.textContent = msg; el.style.color = err ? "#ff6b74" : "#9fb3d0"; }
};
const el = (id: string) => document.getElementById(id) as HTMLElement;
const cvEl = (id: string) => document.getElementById(id) as HTMLCanvasElement;

async function main() {
  if (!(navigator as unknown as { gpu?: unknown }).gpu) { status("WebGPU not available — try Chrome/Edge 113+ or Safari 18+.", true); return; }
  const gpu = await initDevice();
  const preferred = (navigator as unknown as { gpu: GPU }).gpu.getPreferredCanvasFormat();
  const srgb = (preferred + "-srgb") as GPUTextureFormat;
  // Capability probe: pick the SDF resolution cap + refine cadence from the measured device tier, so a
  // phone stays smooth on a big TotalSegmentator CT while a high-end GPU renders it at full detail.
  const budget = await SegBudget.probe(gpu.device);

  const names = ["axial", "coronal", "sagittal", "threeD"] as const;
  const cv: Record<string, HTMLCanvasElement> = {}, cx: Record<string, GPUCanvasContext> = {};
  for (const n of names) {
    cv[n] = cvEl("c-" + n);
    cx[n] = cv[n].getContext("webgpu") as GPUCanvasContext;
    cx[n].configure({ device: gpu.device, format: preferred, viewFormats: [srgb], alphaMode: "opaque" });
  }

  const planes = [
    { cell: "axial", orient: "axial" },
    { cell: "coronal", orient: "coronal" },
    { cell: "sagittal", orient: "sagittal" },
  ] as const;

  let rs: SegrouletteScene | null = null;
  let sliceIx: SliceInteractor | null = null;   // Slicer-faithful voxel stepping, rebuilt per case
  const off: Record<string, number> = { axial: 0.5, coronal: 0.5, sagittal: 0.5 };
  // Shared Slicer-faithful 3D camera (framedCamera + attachCameraControls), same as every other
  // demo — so the trackball direction and feel are identical everywhere. Reframed on each spin.
  const camera = framedCamera([0, 0, 0], 100);
  let sliceDt = performance.now();
  const drawSlice = (p: { cell: "axial" | "coronal" | "sagittal"; orient: "axial" | "coronal" | "sagittal" }) => {
    if (!rs || !cv[p.cell].width) return;
    rs.slice.setPlane(p.orient, off[p.cell]);
    // ONE texture view for both passes: the slice fills it, then the probe card composites on top
    // with loadOp "load". Two getCurrentTexture() calls in a frame return the same texture, but
    // taking the view once keeps the ordering obvious.
    const view = cx[p.cell].getCurrentTexture().createView({ format: srgb });
    rs.slice.renderToView(view, cv[p.cell].width, cv[p.cell].height);
    const pc = probeCards[p.cell];
    if (pc && labelsOn) {
      const now = performance.now(), dt = Math.min(0.05, (now - sliceDt) / 1000);
      sliceDt = now;
      // While the force layout is still settling, keep redrawing this cell so the card glides in
      // rather than freezing mid-flight (slices are otherwise drawn on demand, not on a loop).
      if (pc.draw(view, cv[p.cell].width, cv[p.cell].height, dpr3, dt)) {
        requestAnimationFrame(() => drawSlice(p));
      }
    }
  };
  // Adaptive 3D rendering (budget × temporal AA), via the shared mountAdaptive3d — the heavy view
  // (colorized 77-segment volumes). Orbiting renders budget-scaled low-res Catmull-Rom-upsampled
  // frames (coalesced to display rate); settling converges to a supersampled AA image. Slices are
  // cheap 2D, on-demand. `draw3d()` kicks the loop; onFrame keeps the crosshair overlay in sync.
  let xhair: Crosshair4up | null = null;
  const dpr3 = Math.min(2, globalThis.devicePixelRatio || 1);
  const cardFont = buildFontAtlas({ sizePx: 44, spread: 6, fontFamily: "Helvetica, \"Helvetica Neue\", Arial, sans-serif" });
  let cardDt = performance.now();
  let labelsOn = true;   // "Segment labels" toggle in the SlicerLive popup (on by default)

  // ---- Segment probe (Andrey Fedorov's request: OHIF-style "what is under my cursor") ---------
  // Hovering a slice puts ONE label card on that cell, anchored at the voxel under the pointer.
  // Hovering the 3D view ray-casts to the same >=50%-opacity sample the crosshair pick uses and
  // narrows the standing card set to just that segment, so a 81-segment case stops being a wall of
  // tags the moment you point at something. Both read rs.segmentAt(), so 2D and 3D always agree.
  const probeCards: Record<string, ProbeCard> = {};
  let lastHit3d: number | null = null;        // segment the 3D ray last found (card OR highlight)
  // The probed segment must keep its card even when it is not one of the standing cards: with 81
  // segments only the largest ~15 get one, and a probe that silently named nothing would be worse
  // than no probe. segCards therefore only ever NARROWS; the dedicated 3D probe card fills the gap.
  const probeStyle = { scale: 1.15 };
  // Segment label cards over the 3D view — SHARP 2D overlay (stays full-res while the volume moves and
  // temporally settles). Force layout uses the whole-scene screen AABB so cards ring out to the sides,
  // clear of the visible data. (The ray-marched glass-slab CardField path is kept in render/card-field.ts
  // + render/scene-cards.ts for the future hybrid: priority text at full-res frame rate, ray-cast settling.)
  const a3d = mountAdaptive3d({
    scene: () => rs?.scene ?? null,
    view: () => cx.threeD.getCurrentTexture().createView({ format: srgb }),
    size: () => ({ w: cv.threeD.width, h: cv.threeD.height }),
    setCamera: (sc, w, h) => sc.setCamera(camera.position, camera.focalPoint, camera.viewUp, camera.viewAngle, w, h),
    gpu,
    onFrame: () => {
      xhair?.redraw();
      const now = performance.now(), dt = (now - cardDt) / 1000; cardDt = now;
      if (!labelsOn) return;   // labels toggled off → don't draw them over the freshly-rendered 3D frame
      const view = cx.threeD.getCurrentTexture().createView({ format: srgb });
      // Standing cards first, then the probe card on top. While probing, segVisible() has already
      // emptied the standing set, so the two never overlap — this ordering just makes that explicit.
      let moving = segCards.draw(view, cv.threeD.width, cv.threeD.height, dpr3, dt);
      if (probeCards.threeD?.draw(view, cv.threeD.width, cv.threeD.height, dpr3, dt)) moving = true;
      if (moving) a3d.draw();   // keep the loop alive while the cards are still gliding
    },
  });
  const draw3d = () => a3d.draw();
  const segCards = mountSegmentCards(gpu, srgb, cardFont, cv.threeD, camera, {
    apply: (id, action) => {
      if (!rs) return;
      if (action === "reset") rs.setSegmentOpacities(rs.segments.map((s) => [s.num, 1]));
      else if (action === "hide") rs.setSegmentOpacity(id, 0);
      else rs.setSegmentOpacities(rs.segments.map((s) => [s.num, s.num === id ? 1 : 0.4]));   // isolate
      redrawSlices(); draw3d();
    },
    redraw: () => draw3d(),
    maxCards: 12,
    // Keep cards clear of the on-screen chrome over the 3D cell: the SlicerLive logo badge (top-right)
    // and the "3D · …" cell label (top-left). Rects are canvas-relative DEVICE px, clipped to the cell.
    reserved: () => {
      const cr = cv.threeD.getBoundingClientRect();
      if (!cr.width || !cr.height) return [];
      const sx = cv.threeD.width / cr.width, sy = cv.threeD.height / cr.height, pad = 6;
      const out: { x: number; y: number; w: number; h: number }[] = [];
      for (const sel of ["#sl-badge", "#lab-threeD"]) {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const x0 = Math.max(r.left, cr.left), y0 = Math.max(r.top, cr.top), x1 = Math.min(r.right, cr.right), y1 = Math.min(r.bottom, cr.bottom);
        if (x1 <= x0 || y1 <= y0) continue;   // not over this cell
        out.push({ x: (x0 - cr.left) * sx - pad, y: (y0 - cr.top) * sy - pad, w: (x1 - x0) * sx + 2 * pad, h: (y1 - y0) * sy + 2 * pad });
      }
      return out;
    },
    segVisible: (num) => rs?.isSegmentVisible(num) ?? true,   // hide a segment's card when it's hidden
    thumbs: (num) => rs?.segmentThumbnails(num) ?? undefined,
  });
  (globalThis as unknown as { __segCards?: unknown }).__segCards = segCards;   // test hook
  (globalThis as unknown as { __rs?: unknown }).__rs = () => rs;   // test hook (current scene)
  // One probe card per MPR cell, each projected by that cell's slice geometry, plus one for the 3D
  // cell projected by the shared camera. mountProbeCard holds at most one card, so there is never a
  // layout fight between the probe and the standing tags.
  for (const p of planes) {
    probeCards[p.cell] = mountProbeCard(
      gpu, srgb, cardFont,
      () => sliceProjector(() => rs!.slice, p.orient, () => off[p.cell], () => (sliceIx?.spacing(p.orient) ?? 2) / 2),
      probeStyle,
    );
  }
  probeCards.threeD = mountProbeCard(gpu, srgb, cardFont, () => camera, probeStyle);

  /** Name the segment under a point on a SLICE and park a card on it (or clear). The card is
   *  tethered to the segment's centroid ON THAT SLICE, not to the cursor: an anchor that follows
   *  the mouse drags the leader line around the whole structure for no information. The footprint
   *  bounds become the layout's keep-out, so the card sits outside the segment and off the cursor. */
  const setSliceProbe = (cell: string, orient: "axial" | "coronal" | "sagittal", ras: Vec3 | null, cursorPx?: { x: number; y: number; r: number }) => {
    const hit = ras && rs ? rs.segmentAt(ras) : null;
    if (!hit || !ras || !rs) { probeCards[cell]?.set(null); return null; }
    const fp = rs.segmentSliceFootprint(hit.num, orient, ras);
    const anchor = fp?.centroid ?? ras;
    // The footprint is planar, so its four in-plane corners are the whole keep-out.
    const k = fp
      ? ([[fp.lo[0], fp.lo[1], fp.lo[2]], [fp.hi[0], fp.lo[1], fp.lo[2]], [fp.lo[0], fp.hi[1], fp.hi[2]], [fp.hi[0], fp.hi[1], fp.hi[2]]] as Vec3[])
      : undefined;
    probeCards[cell]?.set({ anchorRAS: anchor, num: hit.num, name: hit.name, color: hit.color, keepOutRAS: k, cursorPx, thumbs: rs.segmentThumbnails(hit.num) ?? undefined });
    return hit.num;
  };

  // 2D: plain hover (no modifier). SHIFT+move belongs to the crosshair, and a held button is a
  // scroll/pan/zoom drag — probing during either would fight the interaction the user is in.
  for (const p of planes) {
    const c = cv[p.cell];
    c.addEventListener("pointermove", (e) => {
      if (!rs || e.shiftKey || e.buttons !== 0) return;
      const r = c.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
      const ras = rs.slice.viewToRas(p.orient, off[p.cell], u, v, r.width / r.height);
      setSliceProbe(p.cell, p.orient, ras, { x: u * c.width, y: v * c.height, r: 34 * dpr3 });
      drawSlice(p);
    });
    c.addEventListener("pointerleave", () => { setSliceProbe(p.cell, p.orient, null); drawSlice(p); });
  }

  // 3D: cast the cursor ray through the LABELMAP (rs.segmentAlongRay), not SceneRenderer.pick().
  // The GPU pick stops at 50% composited opacity, which on a volume-rendered case is skin or a rib
  // — it would name background almost everywhere. Marching the labels answers the question actually
  // being asked, and being CPU-synchronous it needs no in-flight guard and never lags the cursor.
  {
    const c = cv.threeD;
    c.addEventListener("pointermove", (e) => {
      if (!rs || e.shiftKey || e.buttons !== 0) return;
      const r = c.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const x = e.clientX - r.left, y = e.clientY - r.top;
      const far = camera.displayToWorldAtDepth(x, y, 1000, r.width, r.height);
      const o = camera.position;
      const hit = rs.segmentAlongRay(o, [far[0] - o[0], far[1] - o[1], far[2] - o[2]]);
      // The standing cards stay up. If the probed segment already has one, just highlight it —
      // adding a second card for something already labelled is noise, and the highlight is the
      // cheaper answer to "which of these is under my cursor".
      lastHit3d = hit?.num ?? null;
      segCards.setHighlight(hit?.num ?? null);
      probeCards.threeD?.set(hit && !segCards.has(hit.num)
        ? {
          anchorRAS: hit.ras, num: hit.num, name: hit.name, color: hit.color,
          cursorPx: { x: (x / r.width) * c.width, y: (y / r.height) * c.height, r: 38 * dpr3 },
          thumbs: rs.segmentThumbnails(hit.num) ?? undefined,
        }
        : null);
      draw3d();
    });
    c.addEventListener("pointerleave", () => {
      segCards.setHighlight(null);
      probeCards.threeD?.set(null);
      draw3d();
    });
  }

  (globalThis as unknown as { __probeCards?: unknown }).__probeCards = probeCards;   // test hook
  (globalThis as unknown as { __probe3d?: unknown }).__probe3d = () => lastHit3d;     // test hook

  const drawAll = () => { for (const p of planes) drawSlice(p); draw3d(); xhair?.redraw(); };

  // SHARED shift-move crosshair pick — same one-call mount every MPR demo uses. Getters keep it
  // valid across a spin (the scene/slice are rebuilt underneath while the canvases persist).
  const nAxisOf: Record<string, 0 | 1 | 2> = { axial: 2, coronal: 1, sagittal: 0 };
  const jumpAll = (ras: Vec3) => {
    if (!rs) return;
    for (const p of planes) {
      const a = nAxisOf[p.orient];
      off[p.cell] = Math.max(0, Math.min(1, (ras[a] - rs.rasLo[a]) / (rs.rasHi[a] - rs.rasLo[a])));
    }
    drawAll();
  };

  const resize = () => {
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    for (const n of names) { cv[n].width = Math.floor(cv[n].clientWidth * dpr); cv[n].height = Math.floor(cv[n].clientHeight * dpr); }   // hidden (maximized-away) cell -> 0, skipped by draw*
    drawAll();
  };
  globalThis.addEventListener("resize", resize);
  // shared double-click-to-maximize (view-grid): slice cells via attachSliceControls onDoubleClick,
  // the 3D cell via attachDoubleClick. Full-page 2x2 like the real demo.
  const grid = attachViewGrid(document.getElementById("grid")!, names, resize);
  attachDoubleClick(cv.threeD, () => grid.toggleMax("threeD"));

  // Shared chrome: SlicerLive logo popup with the independent 3D layer toggles (modality volume
  // render + segmentation), per-segment visibility, the volume-only ROI crop, and the "?" help
  // cheat-sheet. All state persists across spins.
  let sliceOutline = false;   // slice overlay: fill (default) vs outline — a session preference
  // ROI crop (VOLUME ONLY): Slicer's independent enable + visibility, both off by default. The first
  // time crop is enabled this session, also reveal the box (Slicer's "enable turns it on" behaviour).
  let roiEnabled = false, roiVisible = false, roiFirstEnable = true;
  const redrawSlices = () => { for (const p of planes) drawSlice(p); xhair?.redraw(); };
  const applyRoi = () => { rs?.setRoiEnabled(roiEnabled); rs?.setRoiVisible(roiVisible); draw3d(); xhair?.redraw(); };
  const controls: VizControl[] = [
    // Volume render + Segmentation are unified opacity controls (click = tri-state, drag = live slider),
    // so a semi-transparent VR can be composited with the segmentation.
    { label: "Volume render", getOpacity: () => rs?.volumeOpacity() ?? 1, setOpacity: (o) => { rs?.setVolumeOpacity(o); draw3d(); xhair?.redraw(); }, color: [0.75, 0.78, 0.85] },
    { label: "Segmentation", getOpacity: () => rs?.segOpacity() ?? 1, setOpacity: (o) => { rs?.setSegOpacity(o); draw3d(); xhair?.redraw(); }, disabled: () => !(rs?.hasSeg), color: [0.62, 0.9, 1.0] },
    { label: "Segment labels", get: () => labelsOn, set: (on) => { labelsOn = on; draw3d(); }, disabled: () => !(rs?.hasSeg) },
    { label: "Slice outline", get: () => sliceOutline, set: (on) => { sliceOutline = on; rs?.slice.setOverlayOutline(on); redrawSlices(); }, disabled: () => !(rs?.hasSeg) },
    { label: "Crop volume", get: () => roiEnabled, set: (on) => { roiEnabled = on; if (on && roiFirstEnable) { roiVisible = true; roiFirstEnable = false; } applyRoi(); }, disabled: () => (rs?.volumeOpacity() ?? 0) <= 0 },
    { label: "Show ROI box", get: () => roiVisible, set: (on) => { roiVisible = on; rs?.setRoiVisible(on); draw3d(); xhair?.redraw(); } },
  ];
  const chrome = installChrome({
    controls,
    anchor: cv.threeD.parentElement ?? undefined,
    segments: {
      list: () => (rs?.segments ?? []).map((s) => ({ num: s.num, name: s.name, color: s.color })),
      get: (num) => rs?.segmentOpacity(num) ?? 1,
      set: (num, o) => { rs?.setSegmentOpacity(num, o); redrawSlices(); draw3d(); xhair?.redraw(); },
      setMany: (entries) => { rs?.setSegmentOpacities(entries); redrawSlices(); draw3d(); xhair?.redraw(); },
      enabled: () => !!(rs?.hasSeg) && ((rs?.segOpacity() ?? 0) > 0 || (rs?.volumeOpacity() ?? 0) > 0),
      thumbs: (num) => rs?.segmentThumbnails(num) ?? null,
    },
  });

  // IDC download mosaic (slice thumbnails fill in as the DICOM streams) + the "Details" dialog
  // (citation / license / OHIF + IDC-portal links / full segment list).
  const mosaic = createMosaic(document.querySelector("main")!);
  let lastEntry: (SeriesEntry & Record<string, unknown>) | undefined;
  installIdcInfo(el("details-host"), {
    getEntry: () => lastEntry,
    getSegments: () => rs?.segments ?? [],
    ohifURL: ohifViewerURL,
  });

  // Compact single-line metadata in the thin header (full segment list -> info dialog, later).
  const showMeta = (entry: SeriesEntry | undefined, sc: SegrouletteScene) => {
    const info = el("info");
    if (!info) return;
    const n = sc.segments.length;
    info.innerHTML =
      `<span class="col">${entry?.col ?? "IDC"}</span><span class="mod">${entry?.m ?? ""}</span>` +
      `<span class="sd">${entry?.sd ?? "segmentation"}</span>` +
      `<span class="n">· ${n} segment${n === 1 ? "" : "s"}${entry?.lic ? " · " + entry.lic : ""}</span>`;
  };

  const spinBtn = el("spin") as HTMLButtonElement;
  // ONE progress sink for the download, the SEG decode and the 3D build: the status line, the
  // mosaic caption and its bar. The loader's fractions run to 0.95; the build takes the rest.
  const showProgress = (p: Progress) => {
    status(formatProgress(p));
    mosaic.status(p.msg);
    if (p.frac !== undefined) mosaic.progress(p.frac);
  };
  // Load handlers: progress + the download mosaic (per-slice thumbnails as they stream in).
  const handlers = {
    onProgress: showProgress,
    onSliceCount: (n: number) => mosaic.setCount(n),
    onThumb: (n: number, w: number, h: number, rgba: ArrayBuffer) => mosaic.thumb(n, w, h, rgba),
  };

  // ?s= loads one specific SEG (looked up in the manifest); ?col= narrows the random pool; else all.
  async function pickAndLoad(): Promise<LoadResult> {
    if (SEG_PARAM) {
      cachedManifest ??= await loadManifest(MANIFEST);
      const entry = cachedManifest.rows.find((e) => e.s === SEG_PARAM || (e.s ?? "").startsWith(SEG_PARAM));
      if (!entry) throw new Error(`SEG series "${SEG_PARAM}" not found in the manifest`);
      return loadSeries(entry, handlers);
    }
    return spinRandom(handlers, { manifestUrl: MANIFEST, filter: COL_PARAM ? (e) => e.col === COL_PARAM : undefined });
  }

  async function spin() {
    spinBtn.disabled = true;
    mosaic.reset(); segCards.clear();
    status(SEG_PARAM ? "loading the requested SEG series…" : COL_PARAM ? `spinning within ${COL_PARAM}…` : "spinning… picking a random IDC series");
    try {
      const res: LoadResult = await pickAndLoad();
      lastEntry = res.entry as (SeriesEntry & Record<string, unknown>) | undefined;
      // The build below is synchronous: say what it is doing and let that PAINT first, or the page
      // sits on the decoder's last message, looking hung, for the length of the build.
      const nSeg = res.seg ? res.seg.colors.filter(([num]) => num !== 0).length : 0;
      showProgress({ msg: nSeg ? `building the 3D view · ${nSeg} segment${nSeg === 1 ? "" : "s"}…` : "building the view…", frac: 0.96 });
      await nextPaint();
      rs?.destroy();   // free the previous case's 3D-seg GPU resources before replacing
      rs = buildSegrouletteScene(gpu, srgb, res.ct, res.seg, {
        sdfMaxDim: budget.sdfMaxDim(), sdfMaxVoxels: budget.sdfMaxVoxels(), refineDelayMs: budget.refineDelayMs(),
        onProgress: subProgress(showProgress, 0.97, 1, "3D surfaces: "),   // GPU bake stages as they finish
      });
      // frame: slices at the Slicer default voxel-centre plane; camera fit to the volume
      sliceIx = new SliceInteractor({ ijkToRAS: rs.ijkToRAS, rasLo: rs.rasLo, rasHi: rs.rasHi });
      for (const p of planes) off[p.cell] = slicerDefaultOffset01(p.orient, rs.dims, rs.ijkToRAS, rs.rasLo, rs.rasHi);
      const framed = framedCamera(rs.center, rs.radius);   // Slicer-default framing for this case
      camera.position = framed.position; camera.focalPoint = framed.focalPoint;
      camera.viewUp = framed.viewUp; camera.viewAngle = framed.viewAngle;
      rs.slice.setOverlayOutline(sliceOutline);   // a fresh scene defaults to full VR + seg opacity
      rs.setRoiEnabled(roiEnabled); rs.setRoiVisible(roiVisible);   // carry the crop state into the new case
      chrome.refresh();   // reset toggles / re-apply outline pref per case
      showMeta(res.entry, rs);
      const d3 = document.querySelector(".lab.d3");
      if (d3) d3.textContent = rs.mode === "sdf" ? "3D · segment surfaces" : "3D · volume";
      segCards.setScene(res.ct, res.seg ?? null, rs.segments);
      resize();
      // Up only once the surfaces exist on the GPU: until then the mosaic keeps reporting the bake.
      // Capped, so a GPU that never answers cannot leave Spin disabled for good.
      await Promise.race([rs.ready(), new Promise((r) => setTimeout(r, 20000))]);
      mosaic.done();   // scene is up → fade out the download mosaic
      status(`${res.entry?.col ?? "IDC"} · ${res.entry?.m ?? ""} · ${rs.segments.length} segment${rs.segments.length === 1 ? "" : "s"} · scroll a slice, drag 3D to orbit · Spin for another`);
    } catch (e) {
      mosaic.status("load failed — try Spin again"); mosaic.done();
      status("load failed: " + ((e as Error)?.message ?? e) + " — try Spin again", true);
    } finally {
      spinBtn.disabled = false;
    }
  }
  spinBtn.addEventListener("click", spin);
  if (SEG_PARAM) spinBtn.textContent = "↻ Reload";
  else if (COL_PARAM) spinBtn.textContent = `🎲 ${COL_PARAM}`;

  // slice interaction = the SHARED attachSliceControls (scroll + pan/zoom + contextmenu suppression),
  // the same one the real demo will use — so right-drag zoom, two-finger/ctrl-wheel zoom and pan all
  // behave identically and no browser context menu hijacks the right-drag.
  for (const p of planes) {
    attachSliceControls(cv[p.cell], {
      orient: p.orient,
      getSlice: () => rs!.slice,
      step: (fwd) => { if (sliceIx) off[p.cell] = sliceIx.wheel(p.orient, off[p.cell], fwd); },
      redraw: () => { drawSlice(p); xhair?.redraw(); },
      hooks: { onDoubleClick: () => { grid.toggleMax(p.cell); return true; } },
    });
  }
  // ROI crop widget drag: grab a face/corner/centre handle to resize/move the box; the drag re-crops
  // the volume live (reclip = setClipBox + syncUniforms, no rebuild). Capture-phase, so grabbing a
  // handle stops the gesture from reaching the camera; empty space bubbles through to orbit. Handles
  // are only offered when the box is visible.
  let roiBox0: Box | null = null;
  attachWidgetControls(cv.threeD, camera, {
    getHandles: () => (rs && rs.roiVisible())
      ? rs.roi.handleList().map((h) => ({ id: h.id, world: h.world, data: h.data, cursor: h.cursor }))
      : [],
    getSize: () => ({ w: cv.threeD.width, h: cv.threeD.height }),
    onDragStart: () => { roiBox0 = rs!.roi.snapshot(); },
    onDrag: (h, world) => {
      if (!rs || !roiBox0) return;
      const d: Vec3 = [world[0] - h.world[0], world[1] - h.world[1], world[2] - h.world[2]];
      rs.roi.applyDrag(h.data as HandleMeta, roiBox0, d);
      rs.reclip();                       // re-crop + upload box/handle/clip in one syncUniforms
      draw3d(); xhair?.redraw();
    },
    onHover: (h) => { rs?.roi.setHover(h ? h.id : null); rs?.scene.syncUniforms(); draw3d(); },
    onChange: () => { draw3d(); },
  });
  // 3D trackball = the SHARED Slicer-faithful camera controls (identical direction + feel as every
  // other demo): left=rotate, shift/middle=pan, right=zoom, wheel=dolly. Shift+move (no button)
  // falls through to the crosshair pick (mountCrosshair), since a pick needs no drag.
  attachCameraControls(cv.threeD, camera, { onChange: () => { draw3d(); xhair?.redraw(); } });

  xhair = mountCrosshair({
    cells: { axial: cv.axial, coronal: cv.coronal, sagittal: cv.sagittal, threeD: cv.threeD },
    getScene: () => rs!.scene,
    getSlice: () => rs!.slice,
    getCamera: () => camera,
    getOffset: (o) => off[o],
    onJump: jumpAll,
    // Shift+move in 3D should land on the SEGMENT you are pointing at, not on the skin the volume
    // render happens to put in front of it. Same labelmap ray the hover probe uses; null (nothing
    // segmented under the cursor) falls back to the composited pick.
    pick3d: (u, v) => {
      if (!rs) return null;
      const r = cv.threeD.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      const far = camera.displayToWorldAtDepth(u * r.width, v * r.height, 1000, r.width, r.height);
      const o = camera.position;
      return rs.segmentAlongRay(o, [far[0] - o[0], far[1] - o[1], far[2] - o[2]])?.ras ?? null;
    },
  });

  // introspection for automated tests
  (globalThis as unknown as { __segDbg: unknown }).__segDbg = {
    ready: () => !!rs,
    segments: () => rs?.segments ?? [],
    center: () => rs?.center ?? null,
    crosshair: () => xhair?.state.ras ?? null,
    pick3D: (u: number, v: number) => rs?.scene.pick(u, v) ?? null,
    camera: () => ({ position: [...camera.position], focalPoint: [...camera.focalPoint], viewUp: [...camera.viewUp] }),
    mode: () => rs?.mode ?? null,
    params: () => ({ s: SEG_PARAM, col: COL_PARAM }),
    sliceZoom: (o: "axial" | "coronal" | "sagittal") => rs?.slice.zoom(o) ?? 1,
    hasSeg: () => rs?.hasSeg ?? false,
    setLayers: (v: boolean, s: boolean) => { rs?.setLayers(v, s); draw3d(); xhair?.redraw(); },
    setOutline: (on: boolean) => { rs?.slice.setOverlayOutline(on); for (const p of planes) drawSlice(p); },
    accum: () => rs?.scene.accumCount() ?? -1,
    scale3d: () => a3d.budget.scale(cv.threeD.width, cv.threeD.height),
    converge3d: (n: number) => { a3d.renderSettled(true); for (let i = 1; i < n; i++) a3d.renderSettled(false); return rs?.scene.accumCount() ?? -1; },
    segVis: (num: number) => rs?.isSegmentVisible(num) ?? null,
    setSegVis: (num: number, on: boolean) => { rs?.setSegmentVisible(num, on); for (const p of planes) drawSlice(p); draw3d(); },
    segOpacity: (num: number) => rs?.segmentOpacity(num) ?? null,
    setSegOpacity: (num: number, o: number) => { rs?.setSegmentOpacity(num, o); for (const p of planes) drawSlice(p); draw3d(); },
    roi: () => rs ? { enabled: rs.roiEnabled(), visible: rs.roiVisible(), lo: rs.roi.lo(), hi: rs.roi.hi(), handles: rs.roi.handleList().length } : null,
    setRoi: (en: boolean, vis: boolean) => { roiEnabled = en; roiVisible = vis; if (en) roiFirstEnable = false; rs?.setRoiEnabled(en); rs?.setRoiVisible(vis); draw3d(); },
  };

  status("SlicerLive SEGRoulette — click Spin to load a random IDC segmentation");
  await spin();
}
main().catch((e) => status("error: " + (e?.message ?? e), true));
