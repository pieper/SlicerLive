/// <reference lib="dom" />
// OpenSim walking in a SlicerLive scene.
//
// What runs here, and who wrote it:
//   - ../../runs/opensim/fable/{opensim.ts, scene.ts, unit.ts}: the benchmark run's engine and node
//     classes, used exactly as delivered (unit.ts is fetched as text and defined at run time).
//   - sequences.ts, simulated-model.ts, scene-build.ts and this file: added for the demo.
//   - data/: OpenSim's own output (prep.py).
// The 3D view is a function of the scene: it redraws when the model node changes, whoever changed it.
import { LiveScene } from "../../../../../render/livescene.ts";
import type { Op } from "../../../../../render/liveops.ts";
import { initDevice } from "../../../../../render/device.ts";
import { SceneRenderer, type SceneMesh } from "../../../../../render/scene-renderer.ts";
import { FiducialField } from "../../../../../render/fiducial-field.ts";
import { VtkCamera } from "../../../../../render/vtk-camera.ts";
import { attachCameraControls } from "../../../../../render/demos/camera-control.ts";
import { mountAdaptive3d } from "../../../../../render/demos/accum-loop.ts";
import { mountClassBrowser } from "../../../../../explorer/classbrowser.ts";
import type { Model as ArchModel } from "../../../../../explorer/extract.ts";
import { TypeRegistry } from "../../../../registry.ts";
import { drawData } from "../../runs/opensim/fable/scene.ts";
import { applyBrowser, buildScene, defineUnits, validate, type Walk } from "./scene-build.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const text = async (url: string) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.text(); };
const status = (s: string) => { $("status").textContent = s; };

// ── the compiler, the registry, the units ────────────────────────────────────
status("loading the compiler…");
await new Promise<void>((ok, no) => { const s = document.createElement("script"); s.src = "/dist/typescript.js"; s.onload = () => ok(); s.onerror = () => no(new Error("compiler did not load: run deno run -A types/build.ts")); document.head.append(s); });
const CORE = ["markup", "segmentation", "interaction"];
const [libs, prelude, unit, sequences, simulated, walkText, geomText, ...core] = await Promise.all([
  text("/dist/libs.json").then(JSON.parse), text("/prelude.d.ts"), text("/bench/hard/runs/opensim/fable/unit.ts"), text("sequences.ts"), text("simulated-model.ts"),
  text("data/walk.json"), text("data/geometry.json"), ...CORE.map((n) => text(`/core/${n}.ts`)),
]);
const reg = new TypeRegistry((globalThis as Any).ts, libs, prelude);
for (const src of core) { const r = reg.define(src, { layer: "core" }); if (!r.ok) throw new Error(JSON.stringify(r.diagnostics)); }
const defined = defineUnits(reg, { unit, sequences, simulated });
const live = new LiveScene(location.href, []);
const scene = reg.attach(live);
const opCount = { n: 0, byKind: {} as Record<string, number> }, lastOps: { op: Op; why: ReturnType<TypeRegistry["explain"]> }[] = [];
live.subscribe((c: Any) => {
  if (!c.op) return;
  opCount.n++; const k = c.op.op === "cmd" ? `cmd ${c.op.cmd}` : c.op.op; opCount.byKind[k] = (opCount.byKind[k] ?? 0) + 1;
  lastOps.push({ op: c.op, why: c.op.op === "del" ? undefined : reg.explain(c.op, scene) }); if (lastOps.length > 12) lastOps.shift();
  if (c.id === node?.id) dirty = true;
});

// ── the scene, from OpenSim's output ─────────────────────────────────────────
status("building the scene…");
const walk: Walk = JSON.parse(walkText);
const geometry: Record<string, { positions: number[]; indices: number[] }> = JSON.parse(geomText);
const osim = await text("data/" + walk.model);
let node: Any = null, dirty = true;
const built = buildScene(reg, scene, osim, walk);
node = built.node;
const model = built.model;
const tV = performance.now();
const validation = Object.fromEntries(Object.entries(walk.sequences).map(([k, s]) => [k, validate(model, s)]));
const validateMs = performance.now() - tV;

// ── 3D view ──────────────────────────────────────────────────────────────────
const gpu = await initDevice();
const canvas = $<HTMLCanvasElement>("gl"), preferred = navigator.gpu.getPreferredCanvasFormat(), srgb = (preferred + "-srgb") as GPUTextureFormat;
const ctx = canvas.getContext("webgpu") as GPUCanvasContext;
ctx.configure({ device: gpu.device, format: preferred, viewFormats: [srgb], alphaMode: "opaque" });
const renderer = new SceneRenderer(gpu, srgb);
renderer.build([new FiducialField([{ center: [-1500, -1500, -200], radius: 0.01, color: [0, 0, 0, 0] }, { center: [1500, 4500, 2200], radius: 0.01, color: [0, 0, 0, 0] }])]);
renderer.setBackground(0.045, 0.05, 0.07);
const camera = new VtkCamera();
camera.viewUp = [0, 0, 1]; camera.viewAngle = 30;
const a3d = mountAdaptive3d({
  scene: () => renderer, view: () => ctx.getCurrentTexture().createView({ format: srgb }), size: () => ({ w: canvas.width, h: canvas.height }),
  setCamera: (s, w, h) => s.setCamera(camera.position, camera.focalPoint, camera.viewUp, camera.viewAngle, w, h), gpu,
});
new ResizeObserver(() => {
  const dpr = Math.min(2, devicePixelRatio || 1), el = $("view");
  const w = Math.max(2, Math.floor(el.clientWidth * dpr)), h = Math.max(2, Math.floor(el.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; a3d.draw(); }
}).observe($("view"));
attachCameraControls(canvas, camera, { onChange: () => a3d.draw() });

// bones: every mesh in its body frame (scaled), merged into one buffer; a vertex-to-body table poses it
const bone = (() => {
  const pos: number[] = [], idx: number[] = [], body: number[] = [];
  model.bodies.forEach((b, bi) => {
    for (const m of b.meshes) {
      const g = geometry[m.file]; if (!g) continue;
      const base = pos.length / 3;
      for (let i = 0; i < g.positions.length; i += 3) { pos.push(g.positions[i] * m.scale[0], g.positions[i + 1] * m.scale[1], g.positions[i + 2] * m.scale[2]); body.push(bi); }
      for (const i of g.indices) idx.push(base + i);
    }
  });
  return { local: new Float32Array(pos), indices: new Uint32Array(idx), body: new Uint16Array(body), out: new Float32Array(pos.length) };
})();
const BINS = 8, binColor = (k: number): [number, number, number] => { const a = k / (BINS - 1); return [0.2 + 0.75 * a, 0.32 - 0.22 * a, 0.9 - 0.8 * a]; };
const floor: SceneMesh[] = (() => {
  const tiles: [number[], number[]][] = [[[], []], [[], []]], s = 500;
  for (let a = -2; a < 9; a++) for (let r = -3; r < 3; r++) {
    const [p, ix] = tiles[(a + r) & 1], b = p.length / 3;
    p.push(r * s, a * s, -2, (r + 1) * s, a * s, -2, (r + 1) * s, (a + 1) * s, -2, r * s, (a + 1) * s, -2); ix.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  return tiles.map(([p, ix], k) => ({ id: `floor${k}`, positions: new Float32Array(p), indices: new Uint32Array(ix), color: (k ? [0.13, 0.15, 0.19] : [0.1, 0.115, 0.15]) as [number, number, number], opacity: 1 }));
})();
const toRAS = (M: number[], p: ArrayLike<number>, out: Float32Array | number[], o: number) => {
  out[o] = M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + M[3]; out[o + 1] = M[4] * p[0] + M[5] * p[1] + M[6] * p[2] + M[7]; out[o + 2] = M[8] * p[0] + M[9] * p[1] + M[10] * p[2] + M[11];
};
function tube(pts: number[][], radius: number, pos: number[], idx: number[]) {
  const N = 6, base = pos.length / 3;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], p = pts[i];
    let t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; const tl = Math.hypot(t[0], t[1], t[2]) || 1; t = t.map((x) => x / tl);
    const ref = Math.abs(t[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    let u = [t[1] * ref[2] - t[2] * ref[1], t[2] * ref[0] - t[0] * ref[2], t[0] * ref[1] - t[1] * ref[0]]; const ul = Math.hypot(u[0], u[1], u[2]) || 1; u = u.map((x) => x / ul);
    const v = [t[1] * u[2] - t[2] * u[1], t[2] * u[0] - t[0] * u[2], t[0] * u[1] - t[1] * u[0]];
    for (let k = 0; k < N; k++) { const c = Math.cos(k / N * 2 * Math.PI) * radius, s = Math.sin(k / N * 2 * Math.PI) * radius; pos.push(p[0] + u[0] * c + v[0] * s, p[1] + u[1] * c + v[1] * s, p[2] + u[2] * c + v[2] * s); }
    if (i) for (let k = 0; k < N; k++) { const a0 = base + (i - 1) * N + k, a1 = base + (i - 1) * N + (k + 1) % N, b0 = a0 + N, b1 = a1 + N; idx.push(a0, a1, b0, a1, b1, b0); }
  }
}
function blob(c: number[], r: number, pos: number[], idx: number[]) {
  const b = pos.length / 3;
  pos.push(c[0] + r, c[1], c[2], c[0] - r, c[1], c[2], c[0], c[1] + r, c[2], c[0], c[1] - r, c[2], c[0], c[1], c[2] + r, c[0], c[1], c[2] - r);
  for (const [i, j, k] of [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]]) idx.push(b + i, b + j, b + k);
}
let pelvis = [0, 0, 0], lastPelvis: number[] | null = null, drawMs = 0, meshCount = 0, muscleLengthNow: Record<string, number> = {};
/** Draw the model node as it is in the scene right now. */
function drawModel() {
  const t0 = performance.now();
  const M: number[] = [...node.modelToRAS], d = drawData(model, { ...node.coordinates }), act = node.activations ?? {};
  const meshes: SceneMesh[] = [...floor];
  if (node.showBones) {
    const Ts = model.bodies.map((b) => d.bodies[b.name]), q = [0, 0, 0];
    for (let i = 0, n = bone.body.length; i < n; i++) {
      const T = Ts[bone.body[i]], x = bone.local[3 * i], y = bone.local[3 * i + 1], z = bone.local[3 * i + 2];
      q[0] = T[0] * x + T[1] * y + T[2] * z + T[3]; q[1] = T[4] * x + T[5] * y + T[6] * z + T[7]; q[2] = T[8] * x + T[9] * y + T[10] * z + T[11];
      toRAS(M, q, bone.out, 3 * i);
    }
    const c = node.boneColor; meshes.push({ id: "bones", positions: bone.out.slice(), indices: bone.indices, color: [c[0], c[1], c[2]], opacity: 1 });
  }
  if (node.showMuscles) {
    const bins = Array.from({ length: BINS }, () => ({ pos: [] as number[], idx: [] as number[] })), ras = [0, 0, 0];
    for (const mu of node.muscles) {
      if (mu.visible === false) continue;
      const path = d.muscles[mu.name]; muscleLengthNow[mu.name] = path.length;
      const pts = path.points.map((p) => { toRAS(M, p, ras, 0); return [ras[0], ras[1], ras[2]]; });
      const k = node.colorByActivation ? Math.min(BINS - 1, Math.floor((act[mu.name] ?? 0) * BINS)) : BINS - 1;
      tube(pts, node.muscleRadius, bins[k].pos, bins[k].idx);
    }
    bins.forEach((b, k) => { if (b.idx.length) meshes.push({ id: `muscles${k}`, positions: new Float32Array(b.pos), indices: new Uint32Array(b.idx), color: binColor(k), opacity: 1 }); });
  }
  if (node.showMarkers) {
    const pos: number[] = [], idx: number[] = [], ras = [0, 0, 0];
    for (const p of Object.values(d.markers)) { toRAS(M, p, ras, 0); blob(ras, node.markerRadius, pos, idx); }
    meshes.push({ id: "markers", positions: new Float32Array(pos), indices: new Uint32Array(idx), color: [0.95, 0.45, 0.75], opacity: 1 });
  }
  const pb = d.bodies["pelvis"]; toRAS(M, [pb[3], pb[7], pb[11]], pelvis, 0);
  if ($<HTMLInputElement>("follow").checked || !lastPelvis) {
    const dl = lastPelvis ? [pelvis[0] - lastPelvis[0], pelvis[1] - lastPelvis[1], 0] : null;
    if (!dl) { camera.focalPoint = [pelvis[0], pelvis[1], 820]; camera.position = [pelvis[0] + 2500, pelvis[1] + 1150, 1150]; }
    else { camera.focalPoint = [camera.focalPoint[0] + dl[0], camera.focalPoint[1] + dl[1], camera.focalPoint[2]]; camera.position = [camera.position[0] + dl[0], camera.position[1] + dl[1], camera.position[2]]; }
  }
  lastPelvis = [...pelvis];
  renderer.setMeshes(meshes); meshCount = meshes.length; a3d.draw();
  drawMs = performance.now() - t0;
}

// ── playback: the sequence browser node says which item is current ───────────
let current = "cmc", browser: Any = built.browsers[current];
let clock: { t0: number; item0: number } | null = null;
const seqSel = $<HTMLSelectElement>("seq"), scrub = $<HTMLInputElement>("scrub");
seqSel.innerHTML = Object.entries(walk.sequences).map(([k, s]) => `<option value="${k}">${esc(s.label)}</option>`).join("");
function choose(key: string) {
  if (browser.playbackActive) browser.pause();
  current = key; browser = built.browsers[key]; clock = null;
  scrub.max = String(browser.numberOfItems - 1);
  $("note").textContent = `${walk.sequences[key].note} Source: ${walk.sequences[key].source}`;
  $("play").textContent = "Play";
  step(browser.selectedItemNumber); drawValid(); drawPlot();
}
function step(item: number) { browser.setSelectedItemNumber(item); applyBrowser(browser); }
seqSel.onchange = () => choose(seqSel.value);
scrub.oninput = () => { if (browser.playbackActive) { browser.pause(); $("play").textContent = "Play"; } step(+scrub.value); };
$("play").onclick = () => { if (browser.playbackActive) browser.pause(); else { browser.play(); clock = null; } $("play").textContent = browser.playbackActive ? "Pause" : "Play"; };
$("follow").onchange = () => { dirty = true; };
let lastPanel = 0;
function frame(now: number) {
  if (browser.playbackActive) {
    const fps = browser.playbackRateFps * +$<HTMLSelectElement>("rate").value;
    clock ??= { t0: now, item0: browser.selectedItemNumber };
    const item = (clock.item0 + Math.floor((now - clock.t0) / 1000 * fps)) % browser.numberOfItems;   // wall clock, dropping items if slow
    if (item !== browser.selectedItemNumber) step(item);
  } else clock = null;
  if (dirty) { dirty = false; drawModel(); readout(); }
  if (now - lastPanel > 250) { lastPanel = now; drawNodes(); drawOps(); classes.refresh(); }
  requestAnimationFrame(frame);
}
function readout() {
  const i = browser.selectedItemNumber; scrub.value = String(i);
  $("time").textContent = `t = ${(+browser.selectedIndexValue).toFixed(3)} s · item ${i + 1}/${browser.numberOfItems} · right knee ${(node.coordinate("knee_angle_r") * 180 / Math.PI).toFixed(1)}° · most active: ${node.mostActive(3).join(", ")}`;
  drawPlot();
}

// ── plot: one joint angle and two activations from the sequences in the scene ─
function drawPlot() {
  const c = $<HTMLCanvasElement>("plot"), dpr = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight;
  if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const g = c.getContext("2d")!; g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const [qs, as] = browser.sequences, n = browser.numberOfItems, x = (i: number) => 8 + (w - 16) * i / Math.max(1, n - 1);
  const series: [string, string, number[], number, number][] = [
    ["right knee angle", "#6fb1ff", qs.values.map((v: Any) => v.knee_angle_r * 180 / Math.PI), -80, 80],
    ["soleus_r activation", "#ff6b6b", as.values.map((v: Any) => v.soleus_r), 0, 1],
    ["vas_int_r activation", "#ffd166", as.values.map((v: Any) => v.vas_int_r), 0, 1],
  ];
  g.font = "11px system-ui"; let lx = 10;
  for (const [name, color, ys, lo, hi] of series) {
    g.strokeStyle = color; g.lineWidth = 1.5; g.beginPath();
    ys.forEach((y, i) => { const py = h - 6 - (h - 24) * (Math.min(hi, Math.max(lo, y)) - lo) / (hi - lo); i ? g.lineTo(x(i), py) : g.moveTo(x(i), py); }); g.stroke();
    g.fillStyle = color; g.fillText(name, lx, 12); lx += g.measureText(name).width + 14;
  }
  g.strokeStyle = "#fff"; g.lineWidth = 1; g.beginPath(); g.moveTo(x(browser.selectedItemNumber), 16); g.lineTo(x(browser.selectedItemNumber), h - 2); g.stroke();
}

// ── checked against OpenSim ──────────────────────────────────────────────────
function drawValid() {
  const mm = (v: number) => v * 1000 < 1e-6 ? "&lt; 0.000001 mm" : `${(v * 1000).toPrecision(3)} mm`, cls = (v: number) => v * 1000 > 0.1 ? "bad" : "ok";
  $("valid").innerHTML = `<h4 class="t">This engine against OpenSim ${esc(walk.opensim.split(",")[0])}, every frame (worst error)</h4><table class="t"><tr><th>Sequence</th><th>Frames</th><th>12 bodies</th><th>39 markers</th><th>92 muscle lengths</th></tr>${
    Object.entries(validation).map(([k, v]) => `<tr class="${k === current ? "sel" : ""}"><td>${esc(k)}</td><td>${v.frames}</td><td class="${cls(v.maxBodyErr)}">${mm(v.maxBodyErr)}</td><td class="${cls(v.maxMarkerErr)}">${mm(v.maxMarkerErr)}</td><td class="${cls(v.maxMuscleErr)}">${mm(v.maxMuscleErr)}</td></tr>`).join("")
  }</table><div class="n">Computed in this page in ${validateMs.toFixed(0)} ms. Reference values come from OpenSim (prep.py), in metres.</div>`;
}

// ── class browser, code, mapping, nodes, ops ─────────────────────────────────
const unitOf = (file: string) => file === "prelude.d.ts" ? "prelude" : file.replace(/^units\/|\.ts$/g, "");
const layerOf = (file: string) => { const u = unitOf(file); return u === "prelude" ? "prelude" : reg.units.get(u)?.layer === "core" ? "core" : u === "opensim" ? "bench" : "added"; };
const arch = { layers: [
  { id: "prelude", name: "Vocabulary", blurb: "", color: [0.55, 0.6, 0.7] }, { id: "core", name: "Core node types", blurb: "", color: [0.44, 0.69, 1] },
  { id: "bench", name: "OpenSim (benchmark run)", blurb: "", color: [0.5, 0.9, 0.6] }, { id: "added", name: "Added for this demo", blurb: "", color: [1, 0.82, 0.4] },
], modules: [] } as unknown as ArchModel;
function showCode(file: string, line: number) {
  const u = unitOf(file), src = u === "prelude" ? prelude : reg.units.get(u)?.source ?? "";
  $("code").innerHTML = src.split("\n").map((l, i) => `<div class="${i + 1 === line ? "hl" : ""}"><i>${i + 1}</i>${esc(l) || " "}</div>`).join("");
  $("code").querySelector(".hl")?.scrollIntoView({ block: "center" });
}
const classes = mountClassBrowser($("classes"), { model: arch, lit: () => null, layerOf, showCode, info: (html) => { $("info").innerHTML = html; }, changed: () => {}, classes: () => reg.classModel(), live: () => scene.live("this scene") });
const typeId = (name: string) => { const t = reg.types.get(name) as Any; return `units/${t?.desc?.unit ?? t?.unit ?? "opensim"}.ts#${name}`; };
function drawMap() {
  const kinds: Record<string, number> = {}; let wraps = 0;
  for (const m of model.muscles) { for (const p of m.points as Any[]) kinds[p.kind] = (kinds[p.kind] ?? 0) + 1; wraps += m.wraps.length; }
  const L = (cls: string, member?: string) => `<a class="k" data-mapcls="${esc(cls)}" data-mapmem="${esc(member ?? "")}">${esc(cls)}${member ? "." + esc(member) : ""}</a>`;
  const rows: [string, string, string | number][] = [
    ["Model (.osim)", `${L("MusculoskeletalModel")} node, here its subclass ${L("SimulatedModel")}`, 1],
    ["Body", `${L("ModelBody")} in ${L("MusculoskeletalModel", "bodies")} (name, parent, mesh files)`, model.bodies.length],
    ["Coordinate", `${L("ModelCoordinate")} in ${L("MusculoskeletalModel", "coordinateSet")}; its value in ${L("MusculoskeletalModel", "coordinates")}`, model.coordinates.length],
    ["Coupler constraint", `${L("CoordinateCoupler")} in ${L("MusculoskeletalModel", "couplers")} (linear laws only)`, model.couplers.length],
    ["Marker", `${L("ModelMarker")} in ${L("MusculoskeletalModel", "markers")}`, model.markers.length],
    ["Muscle", `${L("ModelMuscle")} in ${L("MusculoskeletalModel", "muscles")} (name, colour, wrap names)`, model.muscles.length],
    ["Coordinates over time (.sto)", `${L("Sequence")} of ${L("Sequence", "values")}, stepped by ${L("SequenceBrowser")}; also the run's own ${L("Motion")}`, `${Object.keys(walk.sequences).length} × ${L("Sequence")}`],
    ["Muscle activation states", `${L("SimulatedModel", "activations")}, from a second synchronized ${L("Sequence")}`, model.muscles.length],
    ["Joint, spatial transform, splines", `<span class="no">not in the scene: the engine reads them from <code>source</code></span>`, model.joints.length],
    ["Path points (fixed / conditional / moving)", `<span class="no">not in the scene: engine only</span>`, `${kinds.fixed ?? 0} / ${kinds.conditional ?? 0} / ${kinds.moving ?? 0}`],
    ["Wrap surfaces", `<span class="no">names only, in ModelMuscle.wraps</span>`, wraps],
    ["Mass, inertia, muscle force parameters, controls, ground reaction forces", `<span class="no">not mapped</span>`, "—"],
  ];
  $("map").innerHTML = `<h4 class="t">OpenSim concept → scene, counted in ${esc(walk.model)}</h4><table class="t">${rows.map(([a, b, c]) => `<tr><td>${a}</td><td>${b}</td><td>${c}</td></tr>`).join("")}</table>`;
}
$("map").onclick = (e) => { const a = (e.target as HTMLElement).closest<HTMLElement>("a[data-mapcls]"); if (a) classes.select(typeId(a.dataset.mapcls!), a.dataset.mapmem || undefined); };
const brief = (v: unknown): string => Array.isArray(v) ? `[${v.length}]` : v && typeof v === "object" ? `{${Object.keys(v).length}}` : typeof v === "string" ? JSON.stringify(v.length > 28 ? v.slice(0, 26) + "…" : v) : String(typeof v === "number" ? +v.toPrecision(4) : v);
function drawNodes() {
  const rows = [...live.nodes.values()].filter((n) => n.type !== "typeDefinition").map((n) => {
    const t = reg.typeOf(n), { id, type: _t, subtype: _s, refs, ...rest } = n as Record<string, unknown>;
    const f = Object.entries(rest).filter(([k]) => !/^(show|bone|muscleC|muscleR|markerR|visible|loop|rate|playing|indexUnit|indexName|indexType|numeric|geometryBase|modelToRAS|colorBy|playbackLooped|playbackItem)/.test(k)).map(([k, v]) => `${k}: ${brief(v)}`);
    const r = Object.entries((refs ?? {}) as Record<string, string[]>).map(([k, v]) => `${k} → ${v.join(", ")}`);
    return `<div class="row" data-cls="${esc(t?.name ?? "")}" title="${esc([...f, ...r].join("\n"))}"><span class="cls">${esc(t?.name ?? n.type)}</span>${esc(String(id))} <code>${esc([...r, ...f].join("  "))}</code></div>`;
  });
  $("nodes").innerHTML = `<h4 class="t">Nodes in the scene <span class="n">${rows.length} · wire types: ${[...new Set([...live.nodes.values()].map((n) => n.type))].join(", ")}</span></h4>${rows.join("")}`;
}
$("nodes").onclick = (e) => { const r = (e.target as HTMLElement).closest<HTMLElement>(".row"); if (r?.dataset.cls) classes.select(typeId(r.dataset.cls)); };
function drawOps() {
  const rows = lastOps.slice().reverse().map((e) => {
    const o = e.op as Any, body = o.op === "cmd" ? `${o.id}.${o.cmd}(${brief(Object.values(o.args ?? {})[0])})` : o.op === "put" ? `${o.id}` : `${o.id} ${o.path ?? ""}`;
    const why = e.why && e.why.member ? ` → <a data-optype="units/${esc(e.why.unit)}.ts#${esc(e.why.type)}" data-opmember="${esc(e.why.member)}">${esc(e.why.type)}.${esc(e.why.member)}</a>` : "";
    return `<div class="op"><span class="k">${o.op}</span><code>${esc(body)}</code>${why}</div>`;
  });
  $("ops").innerHTML = `<h4 class="t">Ops <span class="n">${opCount.n} · ${Object.entries(opCount.byKind).map(([k, v]) => `${k} ${v}`).join(" · ")}</span></h4>${rows.join("")}`;
}
$("ops").onclick = (e) => { const a = (e.target as HTMLElement).closest<HTMLElement>("a[data-optype]"); if (a) classes.select(a.dataset.optype!, a.dataset.opmember!); };

drawMap(); drawNodes(); drawOps();
await classes.show();
classes.select(typeId("MusculoskeletalModel"));
choose("cmc");
status(`${defined.map((d) => `${d.unit}: ${d.defined.map((x) => x.name).join(", ")} (${d.ms.total.toFixed(0)} ms)`).join(" · ")} · ${live.nodes.size} nodes · ${bone.body.length} bone vertices`);
requestAnimationFrame(frame);
Object.assign(globalThis, { __osim: { reg, scene, live, node, built, classes, validation, choose, step,
  state: () => ({ sequence: current, item: browser.selectedItemNumber, items: browser.numberOfItems, time: +browser.selectedIndexValue, playing: browser.playbackActive,
    kneeDeg: node.coordinate("knee_angle_r") * 180 / Math.PI, pelvisRAS: pelvis.map((x) => +x.toFixed(1)), meshes: meshCount, drawMs: +drawMs.toFixed(1), ops: opCount.n, byKind: opCount.byKind,
    nodes: [...live.nodes.values()].map((n) => `${n.type}${(n as Any).subtype ? "/" + (n as Any).subtype : ""}`), issues: scene.check().length, validation, cb: classes.state(), mostActive: node.mostActive(3),
    semimemLength: muscleLengthNow["semimem_r"] }) } });
