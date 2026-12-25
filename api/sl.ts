/// <reference lib="dom" />
// sl — the SlicerLive scripting API (prototype), on LiveScene.
//
// One object that a page script drives: mount views into the page's own elements, load data,
// and change what is shown through sealed handles. The description a script author reads is
// sl.d.ts; this file must satisfy it.
//
// How it is built, bottom to top:
//   LiveScene (render/livescene.ts)       the model: mrson nodes, write(op), a changes feed
//   mountLiveViews (render/moduleserver)  the views: LiveScene's displayable managers drawing into
//                                         cells, and the interactors that write back to the scene
//   SceneModel (./model.ts)               which nodes `sl` keeps and what each handle reads/writes
//   this file                             the page-facing surface: elements, loading, handles,
//                                         events, the scene document
// So a handle setter is a scene write, a drag in a view is a scene write, and "change" events
// are read off the scene's feed whichever of the two caused them. Nothing here draws.
import { type Gpu, initDevice } from "../render/device.ts";
import { type LiveViews, mountLiveViews } from "../render/moduleserver/live-views.ts";
import type { Change } from "../render/livescene.ts";
import { LocalBlobStore } from "../logic/ingest.ts";
import { buildFontAtlas } from "../render/sdf-text.ts";
import { mountSegmentCards, type SegmentCards } from "../render/segment-cards.ts";
import { nextPaint } from "../render/progress.ts";
import { CT_VR_PRESETS } from "../render/ct-vr-presets.ts";
import { CT_WL_PRESETS } from "../logic/window-level.ts";
import { loadManifest, loadSeries, pickRandom } from "../render/vendor/idc_tools/index.js";
import type { CTVolume, LoadResult, RouletteManifest, SegLabelmap, SeriesEntry } from "../render/vendor/idc_tools/types.d.ts";
import { num, oneOf, options, ras as rasArg, sealed, SlError } from "./errors.ts";
import { mountLayers, mountProgress, mountSegmentList, mountWindowLevel } from "./components.ts";
import { ID, SceneModel } from "./model.ts";
import type {
  Camera, EventName, IdcSeries, Progress, Rendering, SceneDoc, Segment, Segmentation, Sl, Source, Tool, Vec3, View,
  ViewKind, ViewOptions, Volume,
} from "./sl.d.ts";

const KINDS: readonly ViewKind[] = ["axial", "coronal", "sagittal", "3d"];
const TOOLS: readonly Tool[] = ["scroll", "windowLevel", "zoom", "pan"];
const EVENTS: readonly EventName[] = ["load", "progress", "change", "scene"];
/** A view kind is a cell of the Slicer layout: Red is the axial slice, and so on; "1" is the 3D view. */
const CELL: Record<ViewKind, string> = { axial: "Red", coronal: "Green", sagittal: "Yellow", "3d": "1" };
const LABEL: Record<ViewKind, [string, string]> = {
  axial: ["AXIAL", "#f05a5a"], coronal: ["CORONAL", "#5ad07a"], sagittal: ["SAGITTAL", "#e8c85a"], "3d": ["3D", "#9fe9ff"],
};
const DEFAULT_MANIFEST = "https://pieper.github.io/live/legacy/segroulette.json";
/** Which part of the scene a node type is, as "change" events name it. */
const WHAT: Record<string, string[]> = {
  view: ["focus"], crosshair: ["focus"], scalarVolumeDisplay: ["windowLevel"], camera: ["camera"], segmentation: ["segments"],
  volumeRenderingDisplay: ["rendering"], markup: ["rendering"], interaction: ["tool"],
};

const CSS = `
.sl-view { position: relative; min-width: 0; min-height: 0; overflow: hidden; background: #000; }
.sl-view > .sl-label { position: absolute; z-index: 1; top: 6px; left: 8px; font: 700 11px system-ui, sans-serif; letter-spacing: .3px; pointer-events: none; opacity: .9; }
.sl-has-max > .sl-view:not(.sl-max) { display: none !important; }
.sl-has-max > .sl-view.sl-max { grid-area: 1 / 1 / -1 / -1 !important; }
`;

interface ViewRec {
  el: HTMLElement;
  kind: ViewKind;
  cell: string;
  canvas: HTMLCanvasElement | null;   // set once the view is hosted (the GPU is ready)
  opts: ViewOptions;
  handle: View;
}

function createSl(): Sl {
  // ---- state ---------------------------------------------------------------------------------
  let gpu: Gpu | null = null;
  let lv: LiveViews | null = null;                               // the views, once the GPU is ready
  let model: SceneModel | null = null;                           // the scene, as nodes in lv.live
  let shown = false;                                             // a load has put data in the scene
  let data: { ct: CTVolume; seg?: SegLabelmap } | null = null;   // kept so a scene can be pushed to another page
  let origin: Source | null = null;                              // where `data` came from, as a reloadable source
  const views: ViewRec[] = [];
  let cards: SegmentCards | null = null;
  let cardTime = 0;
  let pendingTool: Tool = "scroll";                              // sl.tool set before the scene exists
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

  // "change" events are read off the scene: every write, whoever made it (a handle, a drag in a
  // view, a shared scene), arrives on the LiveScene feed. A part is announced when the value a
  // script would read for it has actually moved.
  const read: Record<string, () => string> = {
    focus: () => JSON.stringify(model!.focus),
    windowLevel: () => `${model!.window}|${model!.level}`,
    camera: () => JSON.stringify(model!.camera),
    segments: () => JSON.stringify([model!.segmentation, model!.segments.map((s) => [s.labelValue, s.opacity, s.visible])]),
    rendering: () => JSON.stringify(model!.rendering),
    tool: () => model!.tool,
  };
  const last: Record<string, string> = {};
  let quiet = 0;   // > 0 while a load rewrites the scene: one "load" is announced at the end instead
  const remember = () => { for (const k of Object.keys(read)) last[k] = read[k](); };
  const onFeed = (c: Change) => {
    if (quiet || !model || c.kind !== "upsert") return;
    for (const what of WHAT[c.type ?? ""] ?? []) {
      if (what !== "tool" && !shown) continue;
      const now = read[what]();
      if (now !== last[what]) { last[what] = now; changed(what); }
    }
  };

  // ---- the GPU, the scene and the views, once -------------------------------------------------
  const gpuReady: Promise<void> = (async () => {
    const nav = navigator as unknown as { gpu?: GPU };
    if (!nav.gpu) throw new SlError("WebGPU is not available in this browser. Chrome or Edge 113+, or Safari 18+, will work.");
    gpu = await initDevice();
    // Cells are created here and moved into the page's elements by hostCell; nothing is laid out by
    // this holder, and no peer is connected: the scene is this page's own.
    const holder = document.createElement("div");
    lv = mountLiveViews(gpu, holder, {
      httpBase: "http://sl.invalid/mrson/", wsUrl: "ws://sl.invalid/", connect: false, chrome: false, releaseOnRemove: true, sliceFit: "contain", roiHandles: true,
      onToggleMaximize: (cell) => { const v = views.find((x) => x.cell === cell); if (v) v.handle.maximized = !v.handle.maximized; },
      on3dFrame: drawCards,
    });
    model = new SceneModel(lv.live, new LocalBlobStore());
    model.ensureViewState();
    model.tool = pendingTool;
    remember();
    lv.live.subscribe(onFeed);
    for (const v of views) host(v);
  })();
  gpuReady.catch(() => {});   // reported by whichever call awaits it

  function host(v: ViewRec) {
    if (!lv || v.canvas) return;
    const cell = lv.hostCell(v.cell, v.kind === "3d" ? "3d" : "slice", v.el);
    cell.overlay.classList.add("sl-overlay");
    v.canvas = cell.canvas;
    if (v.kind === "3d" && v.opts.segmentLabels) setupCards(v);
    if (shown) refit();   // a view added after the load needs its plane
  }

  // Floating name cards on the segments: a decoration drawn over the 3D frame, which acts on the
  // segmentation through the same handles a script uses.
  function setupCards(v: ViewRec) {
    const three = lv!.three;
    const font = buildFontAtlas({ sizePx: 44, spread: 6, fontFamily: 'Helvetica, "Helvetica Neue", Arial, sans-serif' });
    cards = mountSegmentCards(gpu!, three.format, font, three.canvas, three.camera, {
      apply: (id, action) => {
        if (action === "reset") segmentation.showAll();
        else if (action === "hide") segmentation.segment(id).visible = false;
        else segmentation.isolate(id, 0.4);
      },
      redraw: () => three.redraw(),
      maxCards: 12,
      // Keep cards off the view's corner label (device pixels, relative to the canvas).
      reserved: () => {
        const lab = v.el.querySelector(".sl-label"), cr = three.canvas.getBoundingClientRect();
        if (!lab || !cr.width) return [];
        const r = lab.getBoundingClientRect(), k = three.canvas.width / cr.width, pad = 6;
        return [{ x: (r.left - cr.left) * k - pad, y: (r.top - cr.top) * k - pad, w: r.width * k + 2 * pad, h: r.height * k + 2 * pad }];
      },
      segVisible: (id) => { const s = model?.segments.find((x) => x.labelValue === id); return !!s && s.visible && s.opacity > 0; },
    });
    if (shown && data) cards.setScene(data.ct, data.seg ?? null, cardSegments());
  }
  function drawCards() {
    const now = performance.now(), dt = (now - cardTime) / 1000; cardTime = now;
    if (!cards || !lv) return;
    const three = lv.three, dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    if (cards.draw(three.context.getCurrentTexture().createView({ format: three.format }), three.canvas.width, three.canvas.height, dpr, dt)) three.redraw();
  }
  const cardSegments = () => model!.segments.map((s) => ({ num: s.labelValue, name: s.name, color: s.color, voxels: s.voxels }));

  // ---- views ---------------------------------------------------------------------------------
  const size = (v: ViewRec) => ({ w: v.canvas?.clientWidth ?? 0, h: v.canvas?.clientHeight ?? 0 });
  const toScreen = (v: ViewRec, p: Vec3): { x: number; y: number } | null => {
    const { w, h } = size(v);
    if (!lv || !shown || !w || !h) return null;
    if (v.kind === "3d") {
      const s = lv.three.camera.worldToDisplay(p, w, h);
      return s.depth > 0 ? { x: s.x, y: s.y } : null;
    }
    const s = lv.rasToCell(v.cell, p);
    return s ? { x: s.u * w, y: s.v * h } : null;
  };

  const view = (el: HTMLElement, kindArg: ViewKind, optsArg?: ViewOptions): View => {
    if (!(el instanceof HTMLElement)) throw new SlError("sl.view(el, kind): el must be an element of the page, e.g. document.getElementById(...).");
    const kind = oneOf(kindArg, KINDS, "A view's kind");
    const opts = options<ViewOptions>(optsArg, ["label", "segmentLabels"], "sl.view options") as ViewOptions;
    if (views.some((v) => v.el === el)) throw new SlError("That element already holds a view.");
    if (kind === "3d" && views.some((v) => v.kind === "3d")) throw new SlError("This page already has a 3D view; only one is supported.");
    if (views.some((v) => v.kind === kind)) {
      throw new SlError(`This page already has ${kind === "axial" ? "an" : "a"} ${kind} view. A second view of one kind is not yet supported on LiveScene: each kind is one cell of the scene's layout (${KINDS.map((k) => `${k} = ${CELL[k]}`).join(", ")}).`);
    }
    if (!document.getElementById("sl-style")) {
      const st = document.createElement("style"); st.id = "sl-style"; st.textContent = CSS; document.head.prepend(st);
    }
    el.classList.add("sl-view");
    el.dataset.slView = kind;
    if (opts.label !== false) {
      const lab = el.appendChild(document.createElement("span"));
      lab.className = "sl-label";
      lab.textContent = opts.label ?? LABEL[kind][0];
      lab.style.color = LABEL[kind][1];
    }
    const rec: ViewRec = { el, kind, cell: CELL[kind], canvas: null, opts, handle: null as unknown as View };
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
        need("view.toRAS");
        const { w, h } = size(rec);
        const p = lv!.cellToRas(rec.cell, num(x, "x") / (w || 1), num(y, "y") / (h || 1));
        if (!p) throw new SlError("view.toRAS: this view is not showing the image yet.");
        return p;
      },
    }, "A view");
    views.push(rec);
    host(rec);
    return rec.handle;
  };

  // ---- loading -------------------------------------------------------------------------------
  const nothingLoaded = (what: string) => new SlError(`${what} needs data: nothing is loaded yet. Use "await sl.load(...)" first.`);
  const need = (what: string): SceneModel => { if (!model || !shown) throw nothingLoaded(what); return model; };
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

  /** Fit every slice view to the image and put the planes through its centre (Slicer's
   *  FitSliceToVolumes): the views write the slice nodes. */
  const refit = () => { const m = model!; const [lo, hi] = m.bounds; lv!.fitVolume(lo, hi, m.ijkToRAS); };
  /** Resolves when the displayable managers have drawn what the scene now holds. */
  const drawn = async (hasSeg: boolean): Promise<void> => {
    const want = views.filter((v) => v.kind !== "3d").map((v) => v.cell), has3d = views.some((v) => v.kind === "3d");
    const end = performance.now() + 30000;
    for (;;) {
      const s = lv!.shown();
      if (want.every((c) => s.backgrounds.includes(c)) && (!has3d || s.volume3d) && (!hasSeg || s.segmentation)) break;
      if (performance.now() > end) { console.warn("sl: the views were not all drawn 30 s after the load", s); break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    await nextPaint();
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
    progress({ msg: n ? `building the scene · ${n} segment${n === 1 ? "" : "s"}…` : "building the scene…", frac: 0.96 });
    await nextPaint();
    if (res.seg?.extra?.length) console.warn(`sl: this segmentation has overlapping segments (${res.seg.extra.length + 1} label layers); only the first layer is shown on LiveScene for now.`);
    const m = model!;
    quiet++;
    try {
      // The nodes: image + display, rendering + transfer function + crop box, segmentation.
      await m.setData(res.ct, res.seg, { name: [meta.collection, meta.modality].filter(Boolean).join(" ") || "Volume", info: meta });
      if (seq !== loadSeq) return;
      data = { ct: res.ct, seg: res.seg };
      origin = from;
      shown = true;
      refit();
      segHandles = m.segments.map((s) => makeSegment(s.labelValue));
      cards?.setScene(res.ct, res.seg ?? null, cardSegments());
      progress({ msg: "drawing…", frac: 0.98 });
      await drawn(m.segments.length > 0);
    } finally { quiet--; }
    if (seq !== loadSeq) return;
    remember();
    emit("progress", { msg: "", frac: 1, done: true });
    emit("load", { volume, segmentation });
    changed("load");
  }

  // ---- handles: each getter reads a node, each setter is a scene write -------------------------
  const WL_NAMES = CT_WL_PRESETS.map((p) => p.name);
  const VR_NAMES = CT_VR_PRESETS.map((p) => p.name);

  const rendering = sealed<Rendering>({
    get opacity() { return need("sl.volume.rendering").rendering.opacity; },
    set opacity(o: number) { need("sl.volume.rendering").setRendering({ opacity: num(o, "rendering.opacity", 0, 1) }); },
    get preset() { return need("sl.volume.rendering").rendering.preset; },
    set preset(name: string | null) {
      const m = need("sl.volume.rendering");
      if (name !== null) name = VR_NAMES.find((n) => n.toLowerCase() === String(name).toLowerCase()) ?? oneOf(name, VR_NAMES, "rendering.preset");
      m.setRendering({ preset: name });
    },
    get shift() { return need("sl.volume.rendering").rendering.shift; },
    set shift(x: number) { need("sl.volume.rendering").setRendering({ shift: num(x, "rendering.shift") }); },
    get crop() { return need("sl.volume.rendering").rendering.crop; },
    set crop(on: boolean) { need("sl.volume.rendering").setRendering({ crop: !!on }); },
    get cropBox() { return need("sl.volume.rendering").rendering.cropBox; },
    set cropBox(on: boolean) { need("sl.volume.rendering").setRendering({ cropBox: !!on }); },
  }, "sl.volume.rendering");

  const volume = sealed<Volume>({
    get window() { return need("sl.volume").window; },
    set window(w: number) { const m = need("sl.volume"); m.setWindowLevel(num(w, "volume.window", 0), m.level); },
    get level() { return need("sl.volume").level; },
    set level(l: number) { const m = need("sl.volume"); m.setWindowLevel(m.window, num(l, "volume.level")); },
    applyPreset(name: string) {
      const low = String(name).toLowerCase();
      const hit = CT_WL_PRESETS.find((p) => p.name.toLowerCase() === low || p.name.toLowerCase() === "ct " + low);
      if (!hit) { oneOf(name, WL_NAMES, "A window/level preset"); return; }
      need("Window/level").setWindowLevel(hit.window, hit.level);
    },
    get range() { return need("sl.volume").range; },
    get dims() { return need("sl.volume").dims as Vec3; },
    get modality() { return need("sl.volume").modality; },
    get bounds() { const [min, max] = need("sl.volume").bounds; return { min, max }; },
    get info() { return need("sl.volume").info; },
    rendering,
  }, "sl.volume");

  const makeSegment = (id: number): Segment => {
    const s = () => need("A segment").segments.find((x) => x.labelValue === id)!;
    return sealed<Segment>({
      id,
      get name() { return s().name; },
      get color() { return [...s().color] as Vec3; },
      get voxels() { return s().voxels; },
      get opacity() { return s().opacity; },
      set opacity(o: number) { need("A segment").setSegmentOpacities([[id, num(o, "segment.opacity", 0, 1)]]); },
      get visible() { const x = s(); return x.visible && x.opacity > 0; },
      set visible(on: boolean) { need("A segment").setSegmentOpacities([[id, on ? 1 : 0]]); },
    }, `Segment ${id}`);
  };

  const segmentation = sealed<Segmentation>({
    get segments() { return segHandles as readonly Segment[]; },
    get opacity() { return model && shown ? model.segmentation.opacity : 1; },
    set opacity(o: number) { need("sl.segmentation").setSegmentation({ opacity: num(o, "segmentation.opacity", 0, 1) }); },
    get fill() { return model && shown ? model.segmentation.fill : 0; },
    set fill(o: number) { need("sl.segmentation").setSegmentation({ fill: num(o, "segmentation.fill", 0, 1) }); },
    get outline() { return model && shown ? model.segmentation.outline : false; },
    set outline(on: boolean) { need("sl.segmentation").setSegmentation({ outline: !!on }); },
    isolate(id: number, others = 0) {
      segmentation.segment(id);
      num(others, "isolate(id, others)", 0, 1);
      need("sl.segmentation").setSegmentOpacities(segHandles.map((s) => [s.id, s.id === id ? 1 : others]));
    },
    showAll() { need("sl.segmentation").setSegmentOpacities(segHandles.map((s) => [s.id, 1])); },
    segment(id: number) {
      const hit = segHandles.find((s) => s.id === id);
      if (!hit) throw new SlError(`There is no segment ${JSON.stringify(id)}. Segment ids: ${segHandles.map((s) => `${s.id} (${s.name})`).join(", ") || "none loaded"}.`);
      return hit;
    },
  }, "sl.segmentation");

  const scene0 = (): SceneModel => { if (!model) throw new SlError("sl.camera is not ready: the GPU is still starting. Use it after \"await sl.load(...)\"."); return model; };
  const cam = sealed<Camera>({
    get position() { return scene0().camera.position; },
    set position(p: Vec3) { scene0().setCamera({ position: rasArg(p, "camera.position") }); },
    get focalPoint() { return scene0().camera.focalPoint; },
    set focalPoint(p: Vec3) { scene0().setCamera({ focalPoint: rasArg(p, "camera.focalPoint") }); },
    get viewUp() { return scene0().camera.viewUp; },
    set viewUp(p: Vec3) { scene0().setCamera({ viewUp: rasArg(p, "camera.viewUp") }); },
    get viewAngle() { return scene0().camera.viewAngle; },
    set viewAngle(a: number) { scene0().setCamera({ viewAngle: num(a, "camera.viewAngle", 1, 179) }); },
  }, "sl.camera");

  // ---- the scene as plain data, and sharing it between pages ------------------------------------
  // This document is the page-facing summary of the nodes (source + display settings), kept in
  // its prototype shape. It is read from and applied to the LiveScene through the handles; it is
  // not yet the mrson document itself, and sharing is not yet a LiveSync peer.
  const toJSON = (): SceneDoc => {
    const m = need("sl.scene.toJSON");
    const g = m.segmentation;
    return {
      format: "slicerlive-scene/0",
      source: origin,
      volume: { window: m.window, level: m.level, rendering: m.rendering },
      segmentation: {
        opacity: g.opacity, fill: g.fill, outline: g.outline,
        segments: m.segments.map((s) => ({ id: s.labelValue, name: s.name, color: [...s.color] as Vec3, opacity: s.visible ? s.opacity : 0 })),
      },
      focus: m.focus,
      camera: m.camera,
    };
  };
  const checkDoc = (doc: SceneDoc, what: string) => {
    if (!doc || doc.format !== "slicerlive-scene/0") throw new SlError(`${what}: not a scene document (its "format" must be "slicerlive-scene/0"). Make one with sl.scene.toJSON().`);
  };
  /** Display settings only; quiet about what the document does not carry. */
  const apply = (doc: SceneDoc) => {
    checkDoc(doc, "sl.scene.apply(doc)");
    const m = need("sl.scene.apply");
    const v = doc.volume, r = v?.rendering;
    if (v) m.setWindowLevel(v.window, v.level);
    if (r) m.setRendering({ preset: r.preset, opacity: r.opacity, shift: r.shift, crop: r.crop, cropBox: r.cropBox });
    const g = doc.segmentation;
    if (g && m.segments.length) {
      m.setSegmentation({ opacity: g.opacity, fill: g.fill, outline: g.outline });
      m.setSegmentOpacities(g.segments.map((x) => [x.id, x.opacity]));
    }
    if (doc.camera) m.setCamera(doc.camera);
    if (doc.focus && JSON.stringify(doc.focus) !== JSON.stringify(m.focus)) lv!.jumpTo([...doc.focus]);
  };

  let channel: BroadcastChannel | null = null, channelName: string | null = null;
  let stateQueued = false;
  const sameImages = (doc: SceneDoc) => shown && JSON.stringify(doc.source) === JSON.stringify(origin) &&
    doc.segmentation.segments.length === segHandles.length;
  const share = (name = "slicerlive") => {
    if (channelName === name) return;
    channel?.close();
    channelName = String(name);
    channel = new BroadcastChannel("sl-scene:" + channelName);
    channel.onmessage = async (ev) => {
      const msg = ev.data as { type: string; doc: SceneDoc; data?: { ct: CTVolume; seg?: SegLabelmap }; info?: Record<string, string> };
      try {
        if (msg.type === "state") {
          if (!sameImages(msg.doc)) return;
          applyingRemote = true;
          try { apply(msg.doc); } finally { applyingRemote = false; }
        } else if (msg.type === "scene") {
          applyingRemote = true;
          try {
            if (msg.data) await loadFrom({ volume: msg.data.ct, segmentation: msg.data.seg }, undefined, { origin: msg.doc.source, info: msg.info ?? {} });
            else if (msg.doc.source) await loadFrom(msg.doc.source, undefined);
            apply(msg.doc);
          } finally { applyingRemote = false; }
          emit("scene", { doc: msg.doc });
        }
      } catch (e) { console.error("sl: could not take a shared scene", e); }
    };
  };
  // Small changes made here go to the group once per frame; changes that came FROM the group
  // are not sent back.
  listeners.set("change", new Set([(d) => {
    if (!channel || (d as { remote: boolean }).remote || stateQueued || !shown) return;
    stateQueued = true;
    requestAnimationFrame(() => { stateQueued = false; if (channel && shown) channel.postMessage({ type: "state", doc: toJSON() }); });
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
      const m = need("sl.scene.push");
      if (!channel) share();
      channel!.postMessage({ type: "scene", doc: toJSON(), data, info: m.info });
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
    get loaded() { return shown; },
    get volume() { need("sl.volume"); return volume; },
    get segmentation() { return segmentation; },
    get focus() { return model && shown ? model.focus : [0, 0, 0] as Vec3; },
    set focus(p: Vec3) { api.jumpTo(p); },
    jumpTo(p: Vec3) {
      const q = rasArg(p, "sl.jumpTo(ras)");
      need("sl.jumpTo");
      lv!.jumpTo(q);   // the crosshair node and every slice node
    },
    get tool() { return model ? model.tool : pendingTool; },
    set tool(t: Tool) {
      pendingTool = oneOf(t, TOOLS, "sl.tool");
      if (model) model.tool = pendingTool; else changed("tool");
    },
    reset() {
      const m = need("sl.reset");
      refit();
      m.resetCamera();
      m.hideCrosshair();
    },
    get camera() { return cam; },
    set camera(c: Camera) {
      const o = options<Camera>(c, ["position", "focalPoint", "viewUp", "viewAngle"], "sl.camera");
      scene0().setCamera({
        position: o.position && rasArg(o.position, "camera.position"), focalPoint: o.focalPoint && rasArg(o.focalPoint, "camera.focalPoint"),
        viewUp: o.viewUp && rasArg(o.viewUp, "camera.viewUp"), viewAngle: o.viewAngle === undefined ? undefined : num(o.viewAngle, "camera.viewAngle", 1, 179),
      });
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
      const tool = api.tool;
      if (!model || !shown) return { loaded: false, views: views.map((v) => v.kind), tool };
      const doc = toJSON();
      return {
        loaded: true,
        views: views.map((v) => ({ kind: v.kind, maximized: v.handle.maximized, size: [size(v).w, size(v).h] })),
        tool,
        volume: { ...doc.volume, modality: volume.modality, dims: volume.dims, range: volume.range, bounds: volume.bounds, info: volume.info },
        segmentation: doc.segmentation,
        focus: doc.focus, camera: doc.camera, source: doc.source, sharing: channelName,
        nodes: [...model.live.nodes.values()].map((n) => `${n.type}:${n.id}`),
      };
    },
    presets: Object.freeze({ windowLevel: WL_NAMES, rendering: VR_NAMES }),
    get gpu() { return gpu; },
    lib: Object.freeze({
      get live() { return lv?.live ?? null; },     // the LiveScene: nodes, write(op), subscribe()
      get views() { return lv; },                  // mountLiveViews: the cells and their interactors
      get model() { return model; },               // which nodes sl keeps (api/model.ts)
      ids: ID,
      redraw: () => lv?.resize(),
      ready: gpuReady,
      CT_VR_PRESETS, CT_WL_PRESETS,
    }),
  };
  return sealed(api, "sl") as unknown as Sl;
}

export const sl: Sl = createSl();
(globalThis as unknown as { sl: Sl }).sl = sl;
