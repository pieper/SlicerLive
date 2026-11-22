// Browser entry for the segment-surface comparison: the algorithms demo's paint-stroke segmentation
// (algorithms-scene.ts, compare mode) drawn twice, side by side, from one camera —
//   left:  the current SlicerLive renderer (SegmentationLogic → JfaSdfBaker → SegmentField), and
//   right: the per-segment surface renderer of Slicer/Slicer#9570 (SegmentationLogic renderMode "label",
//          SlicerLive's default segment renderer).
// Both read the same master labelmap and get the same colours and opacities, so what differs is only
// how each turns labels into surfaces. The controls are the choices that have to be made by eye.
//
// Bundle: deno run -A npm:esbuild@0.21.5 algorithms/demos/segcompare-browser.ts --bundle --format=esm \
//           --outfile=algorithms/demos/segcompare.js
import { initDevice } from "../../render/device.ts";
import { attachCameraControls, framedCamera } from "../../render/demos/camera-control.ts";
import { mountAdaptive3d } from "../../render/demos/accum-loop.ts";
import { buildAlgorithmsScene, voxelLine } from "./algorithms-scene.ts";
import { SegBudget } from "../../logic/seg-budget.ts";
import { JfaSdfBaker } from "../../render/sdf-bake.ts";
import type { OuterSurfaceMode } from "../../render/label-surface-bake.ts";
import type { SceneRenderer } from "../../render/scene-renderer.ts";
import type { Vec3 } from "../../render/mat4.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (msg: string, err = false) => {
  const el = $("status-text");
  el.textContent = msg; el.style.color = err ? "#ff6b74" : "";
};

async function main() {
  if (!(navigator as unknown as { gpu?: unknown }).gpu) { status("WebGPU not available — try Chrome/Edge 113+ or Safari 18+.", true); return; }
  status("initializing WebGPU…");
  const gpu = await initDevice();
  const gpuErr: string[] = [];
  gpu.device.addEventListener("uncapturederror", (e) => gpuErr.push(String((e as GPUUncapturedErrorEvent).error?.message ?? e)));
  const preferred = (navigator as unknown as { gpu: GPU }).gpu.getPreferredCanvasFormat();
  const srgb = (preferred + "-srgb") as GPUTextureFormat;
  const canvases = [$<HTMLCanvasElement>("gpuL"), $<HTMLCanvasElement>("gpuR")];
  const ctxs = canvases.map((c) => {
    const ctx = c.getContext("webgpu") as GPUCanvasContext;
    ctx.configure({ device: gpu.device, format: preferred, viewFormats: [srgb], alphaMode: "opaque" });
    return ctx;
  });

  status("probing device capability…");
  const budget = await SegBudget.probe(gpu.device);
  const a = buildAlgorithmsScene(gpu, srgb, { refineDelayMs: budget.refineDelayMs(), compare: true });
  const camera = framedCamera(a.center, a.radius, 2.8);
  const scenes: (() => SceneRenderer)[] = [() => a.scene, () => a.sceneNew!];
  const views = scenes.map((scene, i) => mountAdaptive3d({
    scene,
    view: () => ctxs[i].getCurrentTexture().createView({ format: srgb }),
    size: () => ({ w: canvases[i].width, h: canvases[i].height }),
    setCamera: (s, w, h) => s.setCamera(camera.position, camera.focalPoint, camera.viewUp, camera.viewAngle, w, h),
    gpu,
  }));
  const draw = () => { for (const v of views) v.draw(); };
  a.onRedraw(draw);

  const resize = () => {
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    for (const c of canvases) { const s = Math.min(760, Math.floor(c.clientWidth * dpr)); c.width = s; c.height = s; }
    draw();
  };
  globalThis.addEventListener("resize", resize);
  for (const c of canvases) attachCameraControls(c, camera, { onChange: draw });

  // ── stats under each view ────────────────────────────────────────────────────────────────────
  const mb = (b: number) => `${(b / 1e6).toFixed(0)} MB`;
  const showStats = () => {
    $("statL").textContent = `${mb(JfaSdfBaker.estimateBytes(a.dims))} on the GPU`;
    const s = a.surface!;
    $("statR").textContent = `${mb(s.byteSize())} on the GPU · last bake ${s.lastBakeMs.toFixed(1)} ms · opacity/colour: palette write only`;
  };
  setInterval(showStats, 500);

  // ── edits (same SegEdit/paint paths as the algorithms demo) ──────────────────────────────────
  let busy = false;
  const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
  let strokeN = 0;
  $("paint").addEventListener("click", async () => {
    if (busy) return; busy = true;
    const R = 55, N = 26;
    const cx = (Math.random() * 2 - 1) * 30, cy = (Math.random() * 2 - 1) * 30, cz = (Math.random() * 2 - 1) * 30;
    a.driver.beginStroke({ segmentId: `stroke_${++strokeN}`, effect: "Paint", brush: { shape: "sphere", diameterMm: 14 } });
    for (let i = 0; i < N; i++) {
      const t = (i / (N - 1)) * Math.PI * 1.5;
      a.driver.addPoint([cx + R * Math.cos(t), cy + R * Math.sin(t) * 0.6, cz + (i / N) * 40 - 20]);
      status(`painting a stroke… ${i + 1}/${N}`);
      await frame();
    }
    a.driver.endStroke();
    status("painted a 14 mm stroke · drag to orbit, scroll to zoom");
    busy = false;
  });

  // A stroke exactly one voxel wide: an arc around the middle of the grid, through and out of the seed
  // sphere (so part of it is a thin segment INSIDE another one), painted a few voxels per frame.
  let thinN = 0;
  $("thinstroke").addEventListener("click", async () => {
    if (busy) return; busy = true;
    const c = a.dims.map((d) => d / 2) as Vec3;
    const rnd = () => { const v = [Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5]; const n = Math.hypot(...v) || 1; return v.map((x) => x / n) as Vec3; };
    const u = rnd();
    let w = rnd();
    const d = u[0] * w[0] + u[1] * w[1] + u[2] * w[2];
    w = w.map((x, i) => x - d * u[i]) as Vec3;
    const wn = Math.hypot(...w) || 1; w = w.map((x) => x / wn) as Vec3;
    const R = 10 + Math.random() * 12;   // voxels; the sphere's radius is 15
    const pts: Vec3[] = [];
    for (let i = 0; i <= 40; i++) {
      const t = (i / 40) * Math.PI * 1.5, ca = Math.cos(t) * R, sa = Math.sin(t) * R;
      pts.push([c[0] + ca * u[0] + sa * w[0], c[1] + ca * u[1] + sa * w[1], c[2] + ca * u[2] + sa * w[2]]);
    }
    const chain: Vec3[] = [];
    for (let i = 1; i < pts.length; i++) {
      const seg = voxelLine(pts[i - 1].map(Math.round) as Vec3, pts[i].map(Math.round) as Vec3);
      for (const v of (chain.length ? seg.slice(1) : seg)) chain.push(v);
    }
    const key = `thin_stroke_${thinN++}`;
    for (let i = 0; i < chain.length; i += 8) {
      a.paintVoxels(chain.slice(Math.max(0, i - 1), i + 8), key);   // overlap one voxel: the chain stays connected
      status(`painting a one-voxel stroke… ${Math.min(chain.length, i + 8)}/${chain.length} voxels`);
      await frame();
    }
    status(`painted a one-voxel stroke (${chain.length} voxels) · make the sphere see-through to find the part inside it`);
    busy = false;
  });

  $("thinset").addEventListener("click", () => {
    a.paintThinSet();
    status("thin test set: sheet (front left), 2×2 rod, diagonal line, single voxel, slabs with 1- and 2-voxel gaps, and a sheet + line inside the sphere");
  });

  let pokeN = 0;
  $("poke").addEventListener("click", () => {
    const R = 70;
    a.poke([(Math.random() * 2 - 1) * R, (Math.random() * 2 - 1) * R, (Math.random() * 2 - 1) * R], 16 + Math.random() * 12);
    status(`poked ${++pokeN} sphere${pokeN === 1 ? "" : "s"}`);
  });
  $("rand").addEventListener("click", () => { a.randomizeLook({ shading: false }); status("random opacity per segment (0.3–1)"); });
  $("opaque").addEventListener("click", () => { a.resetLook(); ($("opacity") as HTMLInputElement).value = "1"; syncOutputs(); status("all segments opaque"); });
  $("reset").addEventListener("click", () => location.reload());

  // ── sliders (coalesced to one apply per frame: each apply re-bakes) ──────────────────────────
  const coalesce = (fn: () => void) => { let pending = false; return () => { if (pending) return; pending = true; requestAnimationFrame(() => { pending = false; fn(); }); }; };
  const num = (id: string) => Number(($(id) as HTMLInputElement).value);
  const syncOutputs = () => {
    $("opacityOut").textContent = num("opacity").toFixed(2);
    const s = num("sigma");
    $("sigmaOut").textContent = `${s.toFixed(2)} voxel · Slicer factor ${(s / 1.7).toFixed(2)} · gap fill ${Math.min(4, Math.floor(s + 1e-6))}`;
    $("seamOut").textContent = `${num("seam").toFixed(2)} px`;
  };
  $("opacity").addEventListener("input", coalesce(() => { a.setAllOpacity(num("opacity")); syncOutputs(); }));
  $("sigma").addEventListener("input", coalesce(() => { a.setSmoothing(num("sigma")); syncOutputs(); }));
  $("seam").addEventListener("input", coalesce(() => { a.surface!.setRenderOptions({ seamPx: num("seam") }); syncOutputs(); }));

  // ── current renderer: method ─────────────────────────────────────────────────────────────────
  const capL: Record<string, string> = {
    outer: "SlicerLive SDF field: blurred inside/outside mask, colour flooded across seams",
    all: "SlicerLive SDF field, interface mode: unsigned distance to every label change",
    gauss: "SlicerLive Gaussian surface: gradient-opacity presence field",
  };
  for (const el of document.querySelectorAll<HTMLInputElement>("input[name=cur]")) {
    el.addEventListener("change", () => {
      if (!el.checked) return;
      if (el.value === "gauss") a.setRenderMode("surface");
      else { a.setBoundaryMode(el.value as "outer" | "all"); a.setRenderMode("sdf"); }
      $("capL").textContent = capL[el.value];
      draw();
    });
  }

  // ── Slicer #9570 method: bake options and live options ───────────────────────────────────────
  const capR: Record<OuterSurfaceMode, string> = {
    twicing: "twicing distance, segment per point from shares, walls between segments",
    blur: "plain Gaussian of the distance (no twicing), segment per point from shares",
    mask: "blurred inside/outside mask (as the current one), segment per point from shares",
  };
  for (const el of document.querySelectorAll<HTMLInputElement>("input[name=outer]")) {
    el.addEventListener("change", () => {
      if (!el.checked) return;
      a.surface!.setBakeOptions({ outer: el.value as OuterSurfaceMode });
      $("capR").textContent = capR[el.value as OuterSurfaceMode];
    });
  }
  const check = (id: string) => ($(id) as HTMLInputElement).checked;
  $("deepest").addEventListener("change", () => a.surface!.setBakeOptions({ keepDeepest: check("deepest") }));
  $("gaps").addEventListener("change", () => a.surface!.setBakeOptions({ fillGaps: check("gaps") }));
  $("thin").addEventListener("change", () => a.surface!.setBakeOptions({ thinRule: check("thin") }));
  $("walls").addEventListener("change", () => a.surface!.setRenderOptions({ walls: check("walls") }));
  $("both").addEventListener("change", () => a.surface!.setRenderOptions({ bothFaces: check("both") }));

  syncOutputs();
  resize();
  showStats();
  status(`${budget.tier}-tier device · drag either view to orbit, scroll/pinch to zoom · try "Thin test set", then lower the opacity`);

  // For automated checks over CDP.
  (globalThis as unknown as { __cmp: unknown }).__cmp = {
    a, camera, draw,
    err: () => gpuErr.length,
    errors: () => gpuErr.slice(),
    stats: () => ({ bakeMs: a.surface!.lastBakeMs, bytes: a.surface!.byteSize(), bake: a.surface!.bakeOptions(), render: a.surface!.renderOptions(), sigma: a.smoothing(), boundary: a.boundaryMode(), mode: a.renderMode() }),
  };
}

main().catch((e) => status(`failed: ${e?.message ?? e}`, true));
