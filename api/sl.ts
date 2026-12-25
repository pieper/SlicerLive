/// <reference lib="dom" />
// sl — the SlicerLive scripting API (prototype).
//
// One object that a page script drives: mount views into the page's own elements, load data,
// and change what is shown through sealed handles. Everything an MPR app used to wire by hand
// (canvas setup, resize, slice offsets, jump-to-RAS, camera framing, crosshair, maximize) lives
// here once. The description a script author reads is sl.d.ts; this file must satisfy it.
//
// PROTOTYPE SCOPE: the scene backend is buildSegrouletteScene (one image volume + one
// segmentation), the path BIR and SEGRoulette already share. It is not yet LiveScene/mrson;
// the SceneDoc below is the seam where that would go.
import { type Gpu, initDevice } from "../render/device.ts";
import { slicerDefaultOffset01 } from "../render/slice-renderer.ts";
import { SliceInteractor } from "../render/slice-interactor.ts";
import { buildSegrouletteScene, type SegrouletteScene } from "../render/demos/segroulette-scene.ts";
import { SegBudget } from "../logic/seg-budget.ts";
import { createCrosshair, drawCross, rasToScreen3D } from "../render/demos/crosshair.ts";
import { attachCameraControls, framedCamera } from "../render/demos/camera-control.ts";
import { attachSliceControls, type SliceControls } from "../render/demos/slice-control.ts";
import { attachDoubleClick } from "../render/demos/view-grid.ts";
import { attachWidgetControls } from "../render/demos/widget-control.ts";
import type { Box, HandleMeta } from "../render/demos/roi-widget.ts";
import { type Adaptive3d, mountAdaptive3d } from "../render/demos/accum-loop.ts";
import { buildFontAtlas } from "../render/sdf-text.ts";
import { mountSegmentCards, type SegmentCards } from "../render/segment-cards.ts";
import { nextPaint, subProgress } from "../render/progress.ts";
import { CT_VR_PRESETS, presetLUT } from "../render/ct-vr-presets.ts";
import { CT_WL_PRESETS } from "../logic/window-level.ts";
import { loadManifest, loadSeries, pickRandom } from "../render/vendor/idc_tools/index.js";
import type { CTVolume, LoadResult, RouletteManifest, SegLabelmap, SeriesEntry } from "../render/vendor/idc_tools/types.d.ts";
import { num, oneOf, options, ras as rasArg, sealed, SlError } from "./errors.ts";
import { mountLayers, mountProgress, mountSegmentList, mountWindowLevel } from "./components.ts";
import type {
  Camera, EventName, IdcSeries, Progress, Rendering, SceneDoc, Segment, Segmentation, Sl, Source, Tool, Vec3, View,
  ViewKind, ViewOptions, Volume,
} from "./sl.d.ts";

type Orient = "axial" | "coronal" | "sagittal";
const ORIENTS: readonly Orient[] = ["axial", "coronal", "sagittal"];
const KINDS: readonly ViewKind[] = ["axial", "coronal", "sagittal", "3d"];
const TOOLS: readonly Tool[] = ["scroll", "windowLevel", "zoom", "pan"];
const EVENTS: readonly EventName[] = ["load", "progress", "change", "scene"];
const AXIS: Record<Orient, 0 | 1 | 2> = { axial: 2, coronal: 1, sagittal: 0 };
const LABEL: Record<ViewKind, [string, string]> = {
  axial: ["AXIAL", "#f05a5a"], coronal: ["CORONAL", "#5ad07a"], sagittal: ["SAGITTAL", "#e8c85a"], "3d": ["3D", "#9fe9ff"],
};
const DEFAULT_MANIFEST = "https://pieper.github.io/live/legacy/segroulette.json";
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

const CSS = `
.sl-view { position: relative; min-width: 0; min-height: 0; overflow: hidden; background: #000; }
.sl-view > canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
.sl-view > canvas.sl-overlay { pointer-events: none; }
.sl-view > .sl-label { position: absolute; top: 6px; left: 8px; font: 700 11px system-ui, sans-serif; letter-spacing: .3px; pointer-events: none; opacity: .9; }
.sl-has-max > .sl-view:not(.sl-max) { display: none !important; }
.sl-has-max > .sl-view.sl-max { grid-area: 1 / 1 / -1 / -1 !important; }
`;

interface ViewRec {
  el: HTMLElement;
  kind: ViewKind;
  canvas: HTMLCanvasElement;
  overlay: HTMLCanvasElement;
  ctx: GPUCanvasContext | null;
  opts: ViewOptions;
  handle: View;
  controls?: SliceControls;
}

function createSl(): Sl {
  // ---- state ---------------------------------------------------------------------------------
  let gpu: Gpu | null = null;
  let srgb: GPUTextureFormat = "bgra8unorm-srgb";
  let preferred: GPUTextureFormat = "bgra8unorm";
  let budget: SegBudget | null = null;
  let rs: SegrouletteScene | null = null;
  let data: { ct: CTVolume; seg?: SegLabelmap } | null = null;   // kept so a scene can be pushed to another page
  let origin: Source | null = null;                              // where `data` came from, as a reloadable source
  let info: Record<string, string> = {};
  let range: [number, number] = [0, 1];
  let sliceIx: SliceInteractor | null = null;
  const off: Record<Orient, number> = { axial: 0.5, coronal: 0.5, sagittal: 0.5 };
  const camera = framedCamera([0, 0, 0], 100);
  const xhair = createCrosshair(true);
  const views: ViewRec[] = [];
  let a3d: Adaptive3d | null = null;
  let cards: SegmentCards | null = null;
  let cardsOn = false, cardTime = 0;
  let tool: Tool = "scroll";
  let fill = 0.5, outline = false, wlPresetVr: string | null = null;
  let segHandles: Segment[] = [];
  let manifest: RouletteManifest | null = null;
  let loadSeq = 0;

  // ---- events --------------------------------------------------------------------------------
  const listeners = new Map<string, Set<(d: unknown) => void>>();
  const emit = (event: string, detail?: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      try { fn(detail); } catch (e) { console.error(`sl: a "${event}" listener threw`, e); }
    }
  };
  let applyingRemote = false;
  const changed = (what: string) => emit("change", { what, remote: applyingRemote });

  // ---- drawing -------------------------------------------------------------------------------
  const view3d = () => views.find((v) => v.kind === "3d");
  const drawSlice = (v: ViewRec) => {
    if (!rs || !v.ctx || !v.canvas.width || v.kind === "3d") return;
    rs.slice.setPlane(v.kind, off[v.kind]);
    rs.slice.renderToView(v.ctx.getCurrentTexture().createView({ format: srgb }), v.canvas.width, v.canvas.height);
  };
  const drawOverlays = () => {
    for (const v of views) {
      const w = v.canvas.clientWidth, h = v.canvas.clientHeight;
      if (!w || !h) continue;
      const c = v.overlay, g = c.getContext("2d")!;
      if (c.width !== v.canvas.width || c.height !== v.canvas.height) { c.width = v.canvas.width; c.height = v.canvas.height; }
      g.setTransform(c.width / w, 0, 0, c.height / h, 0, 0);
      g.clearRect(0, 0, w, h);
      if (!rs || !xhair.visible || !xhair.ras) continue;
      const p = toScreen(v, xhair.ras);
      if (p && p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h) drawCross(g, p.x, p.y);
    }
  };
  const draw3d = () => a3d?.draw();
  const drawSlices = () => { for (const v of views) drawSlice(v); drawOverlays(); };
  const drawAll = () => { drawSlices(); draw3d(); };

  const toScreen = (v: ViewRec, p: Vec3): { x: number; y: number } | null => {
    const w = v.canvas.clientWidth, h = v.canvas.clientHeight;
    if (!rs || !w || !h) return null;
    if (v.kind === "3d") {
      const s = rasToScreen3D(camera, p, w, h);
      return s ? { x: s.x * w, y: s.y * h } : null;
    }
    const s = rs.slice.rasToView(v.kind, off[v.kind], p, w / h);
    return { x: s.u * w, y: s.v * h };
  };

  const resize = (v: ViewRec) => {
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const w = Math.floor(v.canvas.clientWidth * dpr), h = Math.floor(v.canvas.clientHeight * dpr);
    if (v.canvas.width === w && v.canvas.height === h) return;
    v.canvas.width = w; v.canvas.height = h;   // a hidden view is 0x0 and is skipped by the draws
    if (v.kind === "3d") draw3d(); else drawSlice(v);
    drawOverlays();
  };

  // ---- focus and camera ----------------------------------------------------------------------
  const focus = (): Vec3 => {
    if (!rs) return [0, 0, 0];
    const p: Vec3 = [0, 0, 0];
    for (const o of ORIENTS) { const a = AXIS[o]; p[a] = rs.rasLo[a] + off[o] * (rs.rasHi[a] - rs.rasLo[a]); }
    return p;
  };
  const setFocus = (p: Vec3) => {
    if (!rs) return;
    for (const o of ORIENTS) { const a = AXIS[o]; off[o] = clamp01((p[a] - rs.rasLo[a]) / (rs.rasHi[a] - rs.rasLo[a])); }
    drawAll();
  };
  const frame = () => {
    if (!rs) return;
    for (const o of ORIENTS) off[o] = slicerDefaultOffset01(o, rs.dims, rs.ijkToRAS, rs.rasLo, rs.rasHi);
    const f = framedCamera(rs.center, rs.radius);
    camera.position = f.position; camera.focalPoint = f.focalPoint; camera.viewUp = f.viewUp; camera.viewAngle = f.viewAngle;
  };

  // ---- the GPU, once -------------------------------------------------------------------------
  const gpuReady: Promise<void> = (async () => {
    const nav = navigator as unknown as { gpu?: GPU };
    if (!nav.gpu) throw new SlError("WebGPU is not available in this browser. Chrome or Edge 113+, or Safari 18+, will work.");
    gpu = await initDevice();
    preferred = nav.gpu.getPreferredCanvasFormat();
    srgb = (preferred + "-srgb") as GPUTextureFormat;
    budget = await SegBudget.probe(gpu.device);
    for (const v of views) configure(v);
  })();
  gpuReady.catch(() => {});   // reported by whichever call awaits it

  function configure(v: ViewRec) {
    if (!gpu || v.ctx) return;
    v.ctx = v.canvas.getContext("webgpu") as GPUCanvasContext;
    v.ctx.configure({ device: gpu.device, format: preferred, viewFormats: [srgb], alphaMode: "opaque" });
    if (v.kind === "3d") setup3d(v);
    resize(v);
  }

  const setup3d = (v: ViewRec) => {
    const g = gpu!;
    const cv = v.canvas;
    a3d = mountAdaptive3d({
      scene: () => rs?.scene ?? null,
      view: () => v.ctx!.getCurrentTexture().createView({ format: srgb }),
      size: () => ({ w: cv.width, h: cv.height }),
      setCamera: (sc, w, h) => sc.setCamera(camera.position, camera.focalPoint, camera.viewUp, camera.viewAngle, w, h),
      gpu: g,
      onFrame: () => {
        drawOverlays();
        const now = performance.now(), dt = (now - cardTime) / 1000; cardTime = now;
        if (!cards || !cardsOn) return;
        const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
        if (cards.draw(v.ctx!.getCurrentTexture().createView({ format: srgb }), cv.width, cv.height, dpr, dt)) draw3d();
      },
    });
    // Order matters: cards and the crop widget listen in the capture phase and stop a gesture
    // they own from reaching the camera; anything else falls through to orbit.
    if (v.opts.segmentLabels) {
      cardsOn = true;
      const font = buildFontAtlas({ sizePx: 44, spread: 6, fontFamily: 'Helvetica, "Helvetica Neue", Arial, sans-serif' });
      cards = mountSegmentCards(g, srgb, font, cv, camera, {
        apply: (id, action) => {
          if (action === "reset") segmentation.showAll();
          else if (action === "hide") segmentation.segment(id).visible = false;
          else segmentation.isolate(id, 0.4);
        },
        redraw: draw3d,
        maxCards: 12,
        // Keep cards off the view's corner label (device pixels, relative to the canvas).
        reserved: () => {
          const lab = v.el.querySelector(".sl-label"), cr = cv.getBoundingClientRect();
          if (!lab || !cr.width) return [];
          const r = lab.getBoundingClientRect(), k = cv.width / cr.width, pad = 6;
          return [{ x: (r.left - cr.left) * k - pad, y: (r.top - cr.top) * k - pad, w: r.width * k + 2 * pad, h: r.height * k + 2 * pad }];
        },
        segVisible: (id) => rs?.isSegmentVisible(id) ?? true,
      });
    }
    let box0: Box | null = null;
    attachWidgetControls(cv, camera, {
      getHandles: () => (rs && rs.roiVisible())
        ? rs.roi.handleList().map((h) => ({ id: h.id, world: h.world, data: h.data, cursor: h.cursor }))
        : [],
      getSize: () => ({ w: cv.width, h: cv.height }),
      onDragStart: () => { box0 = rs!.roi.snapshot(); },
      onDrag: (h, world) => {
        if (!rs || !box0) return;
        rs.roi.applyDrag(h.data as HandleMeta, box0, [world[0] - h.world[0], world[1] - h.world[1], world[2] - h.world[2]]);
        rs.reclip(); draw3d();
      },
      onHover: (h) => { rs?.roi.setHover(h ? h.id : null); rs?.scene.syncUniforms(); draw3d(); },
      onChange: draw3d,
    });
    attachCameraControls(cv, camera, { onChange: () => { draw3d(); changed("camera"); }, enabled: () => !!rs });
    attachDoubleClick(cv, () => { v.handle.maximized = !v.handle.maximized; });
    // Shift+move: trace the 3D view to the first mostly-opaque point and jump every view there.
    let busy = false, queued: [number, number] | null = null;
    const pick = async (u: number, w: number) => {
      if (!rs) return;
      busy = true;
      const p = await rs.scene.pick(u, w);
      busy = false;
      if (p) { xhair.set(p); setFocus(p); changed("focus"); }
      if (queued) { const q = queued; queued = null; pick(q[0], q[1]); }
    };
    cv.addEventListener("pointermove", (e) => {
      if (!e.shiftKey || e.buttons !== 0) return;
      const r = cv.getBoundingClientRect(), u = (e.clientX - r.left) / r.width, w = (e.clientY - r.top) / r.height;
      if (busy) queued = [u, w]; else pick(u, w);
    });
  };

  const setupSlice = (v: ViewRec) => {
    const o = v.kind as Orient;
    v.controls = attachSliceControls(v.canvas, {
      orient: o,
      getSlice: () => rs!.slice,
      step: (fwd) => { if (sliceIx) off[o] = sliceIx.wheel(o, off[o], fwd); },
      redraw: () => { for (const x of views) if (x.kind === o) drawSlice(x); drawOverlays(); },
      hooks: {
        onDoubleClick: () => { v.handle.maximized = !v.handle.maximized; return true; },
        onScroll: () => { draw3d(); changed("focus"); },
      },
      leftMode: () => tool === "windowLevel" ? "wl" : tool,
      wl: {
        enabled: () => tool === "windowLevel",
        get: () => [rs!.win, rs!.lev],
        set: (w, l) => setWindowLevel(w, l),
        range: () => range,
        reset: () => { if (data) setWindowLevel(data.ct.win, data.ct.lev); },
      },
    });
    v.canvas.addEventListener("pointermove", (e) => {
      if (!rs || !e.shiftKey || e.buttons !== 0) return;
      const r = v.canvas.getBoundingClientRect();
      const p = rs.slice.viewToRas(o, off[o], (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, r.width / r.height);
      xhair.set(p); setFocus(p); changed("focus");
    });
  };

  // ---- views ---------------------------------------------------------------------------------
  const view = (el: HTMLElement, kindArg: ViewKind, optsArg?: ViewOptions): View => {
    if (!(el instanceof HTMLElement)) throw new SlError("sl.view(el, kind): el must be an element of the page, e.g. document.getElementById(...).");
    const kind = oneOf(kindArg, KINDS, "A view's kind");
    const opts = options<ViewOptions>(optsArg, ["label", "segmentLabels"], "sl.view options") as ViewOptions;
    if (views.some((v) => v.el === el)) throw new SlError("That element already holds a view.");
    if (kind === "3d" && view3d()) throw new SlError("This page already has a 3D view; only one is supported.");
    if (!document.getElementById("sl-style")) {
      const st = document.createElement("style"); st.id = "sl-style"; st.textContent = CSS; document.head.prepend(st);
    }
    el.classList.add("sl-view");
    el.dataset.slView = kind;
    const canvas = el.appendChild(document.createElement("canvas"));
    const overlay = el.appendChild(document.createElement("canvas"));
    overlay.className = "sl-overlay";
    if (opts.label !== false) {
      const lab = el.appendChild(document.createElement("span"));
      lab.className = "sl-label";
      lab.textContent = opts.label ?? LABEL[kind][0];
      lab.style.color = LABEL[kind][1];
    }
    canvas.style.cursor = kind === "3d" ? "grab" : "ns-resize";
    canvas.style.pointerEvents = "none";   // until something is loaded
    const rec: ViewRec = { el, kind, canvas, overlay, ctx: null, opts, handle: null as unknown as View };
    rec.handle = sealed<View>({
      el, kind,
      get maximized() { return el.classList.contains("sl-max"); },
      set maximized(on: boolean) {
        const parent = el.parentElement;
        for (const x of views) if (x.el.parentElement === parent) x.el.classList.toggle("sl-max", !!on && x === rec);
        parent?.classList.toggle("sl-has-max", !!on);
      },
      toScreen: (p: Vec3) => toScreen(rec, rasArg(p, "view.toScreen(ras)")),
      toRAS: (x: number, y: number) => {
        if (kind === "3d") throw new SlError("view.toRAS works on slice views; a 3D view has no single point under the cursor.");
        if (!rs) throw nothingLoaded("view.toRAS");
        const w = canvas.clientWidth, h = canvas.clientHeight;
        return rs.slice.viewToRas(kind, off[kind], num(x, "x") / w, num(y, "y") / h, w / h);
      },
    }, "A view");
    views.push(rec);
    if (kind !== "3d") setupSlice(rec);
    new ResizeObserver(() => resize(rec)).observe(el);
    configure(rec);
    return rec.handle;
  };

  // ---- loading -------------------------------------------------------------------------------
  const nothingLoaded = (what: string) => new SlError(`${what} needs data: nothing is loaded yet. Use "await sl.load(...)" first.`);
  const toEntry = (s: IdcSeries): SeriesEntry => {
    const o = options<IdcSeries>(s, ["series", "bucket", "segmentation", "segmentationBucket", "modality", "collection", "study", "description"], "An idc source");
    if (typeof o.series !== "string" || !o.series) throw new SlError('An idc source needs "series": the crdc series uuid of the images.');
    return {
      c: o.series, cb: o.bucket ?? "idc-open-data", s: o.segmentation, sb: o.segmentation ? (o.segmentationBucket ?? "idc-open-data") : undefined,
      m: (o.modality ?? "CT").toUpperCase(), col: o.collection ?? "IDC", st: o.study, sd: o.description,
    };
  };
  const fromEntry = (e: SeriesEntry): IdcSeries => {
    const s: IdcSeries = { series: e.c };
    if (e.cb) s.bucket = e.cb;
    if (e.s) s.segmentation = e.s;
    if (e.sb) s.segmentationBucket = e.sb;
    if (e.m) s.modality = e.m;
    if (e.col) s.collection = e.col;
    if (e.st) s.study = e.st;
    if (e.sd) s.description = e.sd;
    return s;
  };

  async function loadFrom(source: Source, onProgress: ((p: Progress) => void) | undefined, carried?: { origin: Source | null; info: Record<string, string> }) {
    if (!source || typeof source !== "object") throw new SlError("sl.load(source): source must be { idc: {...} }, { random: true } or { volume: {...} }.");
    const kinds = ["idc", "random", "volume"].filter((k) => k in source);
    if (kinds.length !== 1) {
      throw new SlError(`sl.load(source): source must have exactly one of "idc", "random" or "volume"; this one has ${kinds.length ? kinds.join(" and ") : "none (" + Object.keys(source).join(", ") + ")"}.`);
    }
    await gpuReady;
    const seq = ++loadSeq;
    const progress = (p: Progress) => { if (seq === loadSeq) { emit("progress", p); onProgress?.(p); } };
    emit("progress", { msg: "starting…", frac: 0, start: true });
    const handlers = {
      onProgress: progress,
      onSliceCount: (n: number) => emit("progress", { sliceCount: n }),
      onThumb: (n: number, w: number, h: number, rgba: ArrayBuffer) => emit("progress", { thumb: { n, w, h, rgba } }),
    };
    let res: LoadResult, from: Source | null, meta: Record<string, string> = {};
    try {
      if ("volume" in source) {
        const v = source.volume as CTVolume;
        if (!v?.vol || !v.dims || !v.ijkToRAS) throw new SlError("A volume source needs vol (Int16Array or Float32Array), dims [nx, ny, nz] and ijkToRAS (row-major 4x4).");
        res = { ct: v, seg: source.segmentation as SegLabelmap | undefined };
        from = carried?.origin ?? null;
        meta = carried?.info ?? {};
      } else {
        let entry: SeriesEntry;
        if ("random" in source) {
          const o = options<{ random: true; collection: string; manifest: string }>(source, ["random", "collection", "manifest"], "A random source");
          manifest ??= await loadManifest(o.manifest ?? DEFAULT_MANIFEST);
          const pool = o.collection ? manifest.rows.filter((e) => e.col === o.collection) : manifest.rows;
          if (!pool.length) {
            const cols = [...new Set(manifest.rows.map((e) => e.col))].sort();
            throw new SlError(`No series in collection "${o.collection}". Collections: ${cols.join(", ")}.`);
          }
          entry = pickRandom({ rows: pool });
        } else entry = toEntry(source.idc);
        res = await loadSeries(entry, handlers);
        from = { idc: fromEntry(entry) };
        meta = { collection: entry.col ?? "", modality: entry.m ?? "", description: entry.sd ?? "", licence: entry.lic ?? "", study: entry.st ?? "" };
      }
    } catch (e) {
      emit("progress", { msg: "load failed: " + ((e as Error)?.message ?? e), failed: true });
      throw e;
    }
    if (seq !== loadSeq) return;   // a newer load overtook this one
    const n = res.seg ? res.seg.colors.filter(([id]) => id !== 0).length : 0;
    progress({ msg: n ? `building the 3D view · ${n} segment${n === 1 ? "" : "s"}…` : "building the view…", frac: 0.96 });
    await nextPaint();   // the build is synchronous: let the message show first
    rs?.destroy();
    rs = buildSegrouletteScene(gpu!, srgb, res.ct, res.seg, {
      sdfMaxDim: budget!.sdfMaxDim(), sdfMaxVoxels: budget!.sdfMaxVoxels(), refineDelayMs: budget!.refineDelayMs(),
      onProgress: subProgress(progress, 0.97, 1, "3D surfaces: "),
    });
    data = { ct: res.ct, seg: res.seg };
    origin = from;
    info = meta;
    sliceIx = new SliceInteractor({ ijkToRAS: rs.ijkToRAS, rasLo: rs.rasLo, rasHi: rs.rasHi });
    range = sampleRange(res.ct.vol);
    fill = res.seg ? 0.5 : 0; outline = false; wlPresetVr = null;
    xhair.set(null);
    frame();
    segHandles = rs.segments.map((s) => makeSegment(s.num));
    cards?.setScene(res.ct, res.seg ?? null, rs.segments);
    for (const v of views) { v.canvas.style.pointerEvents = ""; v.controls?.resetView(); }
    drawAll();
    await Promise.race([rs.ready(), new Promise((r) => setTimeout(r, 20000))]);
    if (seq !== loadSeq) return;
    drawAll();
    emit("progress", { msg: "", frac: 1, done: true });
    emit("load", { volume, segmentation });
    changed("load");
  }

  const sampleRange = (v: ArrayLike<number>): [number, number] => {
    let lo = Infinity, hi = -Infinity;
    const stride = Math.max(1, Math.floor(v.length / 200_000));
    for (let i = 0; i < v.length; i += stride) { const x = v[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
    return [lo, hi];
  };

  // ---- handles -------------------------------------------------------------------------------
  const need = (what: string): SegrouletteScene => { if (!rs) throw nothingLoaded(what); return rs; };
  const setWindowLevel = (w: number, l: number) => {
    const s = need("Window/level");
    s.win = Math.max(1e-6, w); s.lev = l;
    s.slice.setWindowLevel(s.win, s.lev);
    s.setVolumeWindow(s.lev - s.win / 2, s.lev + s.win / 2);   // the grayscale 3D rendering follows the slices
    s.scene.syncUniforms();   // the new window is a uniform: without this the 3D view keeps the old one
    drawAll();
    changed("windowLevel");
  };
  const WL_NAMES = CT_WL_PRESETS.map((p) => p.name);
  const VR_NAMES = CT_VR_PRESETS.map((p) => p.name);

  const rendering = sealed<Rendering>({
    get opacity() { return need("sl.volume.rendering").volumeOpacity(); },
    set opacity(o: number) { need("sl.volume.rendering").setVolumeOpacity(num(o, "rendering.opacity", 0, 1)); draw3d(); changed("rendering"); },
    get preset() { return wlPresetVr; },
    set preset(name: string | null) {
      const s = need("sl.volume.rendering");
      if (name === null) s.setVolumePreset(null);
      else {
        const hit = VR_NAMES.find((n) => n.toLowerCase() === String(name).toLowerCase()) ?? oneOf(name, VR_NAMES, "rendering.preset");
        s.setVolumePreset(presetLUT(CT_VR_PRESETS.find((p) => p.name === hit)!));
        name = hit;
      }
      wlPresetVr = name; draw3d(); changed("rendering");
    },
    get shift() { return need("sl.volume.rendering").volumeShift(); },
    set shift(x: number) { need("sl.volume.rendering").setVolumeShift(num(x, "rendering.shift")); draw3d(); changed("rendering"); },
    get crop() { return need("sl.volume.rendering").roiEnabled(); },
    set crop(on: boolean) { need("sl.volume.rendering").setRoiEnabled(!!on); draw3d(); changed("rendering"); },
    get cropBox() { return need("sl.volume.rendering").roiVisible(); },
    set cropBox(on: boolean) { need("sl.volume.rendering").setRoiVisible(!!on); draw3d(); changed("rendering"); },
  }, "sl.volume.rendering");

  const volume = sealed<Volume>({
    get window() { return need("sl.volume").win; },
    set window(w: number) { setWindowLevel(num(w, "volume.window", 0), need("sl.volume").lev); },
    get level() { return need("sl.volume").lev; },
    set level(l: number) { setWindowLevel(need("sl.volume").win, num(l, "volume.level")); },
    applyPreset(name: string) {
      const low = String(name).toLowerCase();
      const hit = CT_WL_PRESETS.find((p) => p.name.toLowerCase() === low || p.name.toLowerCase() === "ct " + low);
      if (!hit) { oneOf(name, WL_NAMES, "A window/level preset"); return; }
      setWindowLevel(hit.window, hit.level);
    },
    get range() { need("sl.volume"); return [range[0], range[1]] as [number, number]; },
    get dims() { return [...need("sl.volume").dims] as Vec3; },
    get modality() { need("sl.volume"); return data?.ct.modality ?? "CT"; },
    get bounds() { const s = need("sl.volume"); return { min: [...s.rasLo] as Vec3, max: [...s.rasHi] as Vec3 }; },
    get info() { need("sl.volume"); return { ...info }; },
    rendering,
  }, "sl.volume");

  const makeSegment = (id: number): Segment => {
    const s = () => need("A segment").segments.find((x) => x.num === id)!;
    return sealed<Segment>({
      id,
      get name() { return s().name; },
      get color() { return [...s().color] as Vec3; },
      get voxels() { return s().voxels; },
      get opacity() { return need("A segment").segmentOpacity(id); },
      set opacity(o: number) { need("A segment").setSegmentOpacity(id, num(o, "segment.opacity", 0, 1)); drawAll(); changed("segments"); },
      get visible() { return need("A segment").isSegmentVisible(id); },
      set visible(on: boolean) { need("A segment").setSegmentOpacity(id, on ? 1 : 0); drawAll(); changed("segments"); },
    }, `Segment ${id}`);
  };
  const setOpacities = (entries: [number, number][]) => { need("sl.segmentation").setSegmentOpacities(entries); drawAll(); changed("segments"); };

  const segmentation = sealed<Segmentation>({
    get segments() { return segHandles as readonly Segment[]; },
    get opacity() { return rs ? rs.segOpacity() : 1; },
    set opacity(o: number) { need("sl.segmentation").setSegOpacity(num(o, "segmentation.opacity", 0, 1)); draw3d(); changed("segments"); },
    get fill() { return fill; },
    set fill(o: number) { fill = num(o, "segmentation.fill", 0, 1); need("sl.segmentation").slice.setOverlayOpacity(fill); drawSlices(); changed("segments"); },
    get outline() { return outline; },
    set outline(on: boolean) { outline = !!on; need("sl.segmentation").slice.setOverlayOutline(outline); drawSlices(); changed("segments"); },
    isolate(id: number, others = 0) {
      segmentation.segment(id);
      num(others, "isolate(id, others)", 0, 1);
      setOpacities(segHandles.map((s) => [s.id, s.id === id ? 1 : others]));
    },
    showAll() { setOpacities(segHandles.map((s) => [s.id, 1])); },
    segment(id: number) {
      const hit = segHandles.find((s) => s.id === id);
      if (!hit) throw new SlError(`There is no segment ${JSON.stringify(id)}. Segment ids: ${segHandles.map((s) => `${s.id} (${s.name})`).join(", ") || "none loaded"}.`);
      return hit;
    },
  }, "sl.segmentation");

  const cam = sealed<Camera>({
    get position() { return [...camera.position] as Vec3; },
    set position(p: Vec3) { camera.position = rasArg(p, "camera.position"); draw3d(); changed("camera"); },
    get focalPoint() { return [...camera.focalPoint] as Vec3; },
    set focalPoint(p: Vec3) { camera.focalPoint = rasArg(p, "camera.focalPoint"); draw3d(); changed("camera"); },
    get viewUp() { return [...camera.viewUp] as Vec3; },
    set viewUp(p: Vec3) { camera.viewUp = rasArg(p, "camera.viewUp"); draw3d(); changed("camera"); },
    get viewAngle() { return camera.viewAngle; },
    set viewAngle(a: number) { camera.viewAngle = num(a, "camera.viewAngle", 1, 179); draw3d(); changed("camera"); },
  }, "sl.camera");

  // ---- the scene as plain data, and sharing it between pages ------------------------------------
  const toJSON = (): SceneDoc => {
    need("sl.scene.toJSON");
    return {
      format: "slicerlive-scene/0",
      source: origin,
      volume: {
        window: volume.window, level: volume.level,
        rendering: { opacity: rendering.opacity, preset: rendering.preset, shift: rendering.shift, crop: rendering.crop, cropBox: rendering.cropBox },
      },
      segmentation: {
        opacity: segmentation.opacity, fill, outline,
        segments: segHandles.map((s) => ({ id: s.id, name: s.name, color: s.color, opacity: s.opacity })),
      },
      focus: focus(),
      camera: { position: cam.position, focalPoint: cam.focalPoint, viewUp: cam.viewUp, viewAngle: cam.viewAngle },
    };
  };
  const checkDoc = (doc: SceneDoc, what: string) => {
    if (!doc || doc.format !== "slicerlive-scene/0") throw new SlError(`${what}: not a scene document (its "format" must be "slicerlive-scene/0"). Make one with sl.scene.toJSON().`);
  };
  /** Display settings only; quiet about what the document does not carry. */
  const apply = (doc: SceneDoc) => {
    checkDoc(doc, "sl.scene.apply(doc)");
    const s = need("sl.scene.apply");
    const was = applyingRemote;
    try {
      const v = doc.volume, r = v?.rendering;
      if (v && (v.window !== s.win || v.level !== s.lev)) setWindowLevel(v.window, v.level);
      if (r) {
        if (r.preset !== rendering.preset) rendering.preset = r.preset;
        if (r.opacity !== rendering.opacity) rendering.opacity = r.opacity;
        if (r.shift !== rendering.shift) rendering.shift = r.shift;
        if (r.crop !== rendering.crop) rendering.crop = r.crop;
        if (r.cropBox !== rendering.cropBox) rendering.cropBox = r.cropBox;
      }
      const g = doc.segmentation;
      if (g && segHandles.length) {
        if (g.opacity !== segmentation.opacity) segmentation.opacity = g.opacity;
        if (g.fill !== fill) segmentation.fill = g.fill;
        if (g.outline !== outline) segmentation.outline = g.outline;
        const want = g.segments.filter((x) => segHandles.some((h) => h.id === x.id && h.opacity !== x.opacity));
        if (want.length) setOpacities(want.map((x) => [x.id, x.opacity]));
      }
      if (doc.camera) {
        camera.position = [...doc.camera.position]; camera.focalPoint = [...doc.camera.focalPoint];
        camera.viewUp = [...doc.camera.viewUp]; camera.viewAngle = doc.camera.viewAngle;
      }
      if (doc.focus) setFocus(doc.focus); else drawAll();
    } finally { applyingRemote = was; }
  };

  let channel: BroadcastChannel | null = null, channelName: string | null = null;
  let stateQueued = false;
  const sameImages = (doc: SceneDoc) => !!rs && JSON.stringify(doc.source) === JSON.stringify(origin) &&
    doc.segmentation.segments.length === segHandles.length;
  const share = (name = "slicerlive") => {
    if (channelName === name) return;
    channel?.close();
    channelName = String(name);
    channel = new BroadcastChannel("sl-scene:" + channelName);
    channel.onmessage = async (ev) => {
      const m = ev.data as { type: string; doc: SceneDoc; data?: { ct: CTVolume; seg?: SegLabelmap }; info?: Record<string, string> };
      try {
        if (m.type === "state") {
          if (!sameImages(m.doc)) return;
          applyingRemote = true;
          try { apply(m.doc); } finally { applyingRemote = false; }
        } else if (m.type === "scene") {
          applyingRemote = true;
          try {
            if (m.data) await loadFrom({ volume: m.data.ct, segmentation: m.data.seg }, undefined, { origin: m.doc.source, info: m.info ?? {} });
            else if (m.doc.source) await loadFrom(m.doc.source, undefined);
            apply(m.doc);
          } finally { applyingRemote = false; }
          emit("scene", { doc: m.doc });
        }
      } catch (e) { console.error("sl: could not take a shared scene", e); }
    };
  };
  // Small changes made here go to the group once per frame; changes that came FROM the group
  // are not sent back.
  listeners.set("change", new Set([(d) => {
    if (!channel || (d as { remote: boolean }).remote || stateQueued || !rs) return;
    stateQueued = true;
    requestAnimationFrame(() => { stateQueued = false; if (channel && rs) channel.postMessage({ type: "state", doc: toJSON() }); });
  }]));

  const scene = sealed({
    toJSON,
    async load(doc: SceneDoc) {
      checkDoc(doc, "sl.scene.load(doc)");
      if (!doc.source) throw new SlError("sl.scene.load(doc): this document has no source to load from (its images were given as arrays). Use sl.scene.push() to hand it to another page, or sl.scene.apply(doc) on a page that already has the images.");
      await loadFrom(doc.source, undefined);
      apply(doc);
    },
    apply,
    share,
    push() {
      need("sl.scene.push");
      if (!channel) share();
      channel!.postMessage({ type: "scene", doc: toJSON(), data, info });
    },
    get sharing() { return channelName; },
  }, "sl.scene");

  // ---- the object ----------------------------------------------------------------------------
  const api = {
    view,
    get views() { return views.map((v) => v.handle) as readonly View[]; },
    async load(source: Source, optsArg?: { onProgress?: (p: Progress) => void }) {
      const o = options<{ onProgress: (p: Progress) => void }>(optsArg, ["onProgress"], "sl.load options");
      await loadFrom(source, o.onProgress);
    },
    get loaded() { return !!rs; },
    get volume() { need("sl.volume"); return volume; },
    get segmentation() { return segmentation; },
    get focus() { return focus(); },
    set focus(p: Vec3) { api.jumpTo(p); },
    jumpTo(p: Vec3) {
      const q = rasArg(p, "sl.jumpTo(ras)");
      need("sl.jumpTo");
      xhair.set(q); setFocus(q); changed("focus");
    },
    get tool() { return tool; },
    set tool(t: Tool) { tool = oneOf(t, TOOLS, "sl.tool"); changed("tool"); },
    reset() {
      need("sl.reset");
      frame(); xhair.set(null);
      for (const v of views) v.controls?.resetView();
      drawAll(); changed("focus");
    },
    get camera() { return cam; },
    set camera(c: Camera) {
      const o = options<Camera>(c, ["position", "focalPoint", "viewUp", "viewAngle"], "sl.camera");
      if (o.position) camera.position = rasArg(o.position, "camera.position");
      if (o.focalPoint) camera.focalPoint = rasArg(o.focalPoint, "camera.focalPoint");
      if (o.viewUp) camera.viewUp = rasArg(o.viewUp, "camera.viewUp");
      if (o.viewAngle !== undefined) camera.viewAngle = num(o.viewAngle, "camera.viewAngle", 1, 179);
      draw3d(); changed("camera");
    },
    segmentList: (el: HTMLElement) => mountSegmentList(api as Sl, el),
    windowLevel: (el: HTMLElement, o?: { presets?: string[] }) => mountWindowLevel(api as Sl, el, o),
    layers: (el: HTMLElement) => mountLayers(api as Sl, el),
    progress: (el: HTMLElement) => mountProgress(api as Sl, el),
    on(event: EventName, fn: (detail: unknown) => void) {
      oneOf(event, EVENTS, "An event name");
      if (typeof fn !== "function") throw new SlError("sl.on(event, fn): fn must be a function.");
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return () => { listeners.get(event)!.delete(fn); };
    },
    scene,
    state() {
      if (!rs) return { loaded: false, views: views.map((v) => v.kind), tool };
      const doc = toJSON();
      return {
        loaded: true,
        views: views.map((v) => ({ kind: v.kind, maximized: v.handle.maximized, size: [v.canvas.clientWidth, v.canvas.clientHeight] })),
        tool,
        volume: { ...doc.volume, modality: volume.modality, dims: volume.dims, range: volume.range, bounds: volume.bounds, info },
        segmentation: doc.segmentation,
        focus: doc.focus, camera: doc.camera, source: doc.source, sharing: channelName,
      };
    },
    presets: Object.freeze({ windowLevel: WL_NAMES, rendering: VR_NAMES }),
    get gpu() { return gpu; },
    lib: Object.freeze({
      get scene() { return rs; },   // the live SegrouletteScene: SceneRenderer, SliceRenderer, ROI widget
      redraw: drawAll,
      ready: gpuReady,
      buildSegrouletteScene, framedCamera, SliceInteractor, CT_VR_PRESETS, CT_WL_PRESETS, presetLUT,
    }),
  };
  return sealed(api, "sl") as unknown as Sl;
}

export const sl: Sl = createSl();
(globalThis as unknown as { sl: Sl }).sl = sl;
