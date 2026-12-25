/// <reference lib="dom" />
// The architecture explorer page. Draws the extracted model (dist/model.json) as stacked plates
// with SlicerLive's own renderer, lights the blocks an app uses, and shows the code beside it.
// Read-only: nothing here edits the model, which is rebuilt from the source by extract.ts.
import { initDevice } from "../render/device.ts";
import { SceneRenderer, type SceneMesh } from "../render/scene-renderer.ts";
import { FiducialField } from "../render/fiducial-field.ts";
import { VtkCamera } from "../render/vtk-camera.ts";
import { attachCameraControls } from "../render/demos/camera-control.ts";
import { mountAdaptive3d } from "../render/demos/accum-loop.ts";
import type { App, Edge, Model } from "./extract.ts";
import { layout, layoutHash, pickTile, type Tile, type Vec3 } from "./layout.ts";
import { type FlatMode, mountFlat } from "./flat.ts";
import { mountClassBrowser } from "./classbrowser.ts";

type Mode = "stack" | "classes" | FlatMode;

type RGB = [number, number, number];
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const css = (c: RGB) => `rgb(${c.map((x) => Math.round(Math.min(1, x) * 255)).join(",")})`;

// ── geometry: everything is boxes and thin prisms, merged into one mesh per colour ──
class Bucket {
  private pos: number[] = []; private idx: number[] = [];
  box(min: Vec3, max: Vec3) {
    const b = this.pos.length / 3;
    for (let i = 0; i < 8; i++) this.pos.push(i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
    for (const f of [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]) this.idx.push(b + f[0], b + f[1], b + f[2], b + f[0], b + f[2], b + f[3]);
  }
  /** A square prism from a to b. */
  rod(a: Vec3, b: Vec3, r: number) {
    const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len = Math.hypot(...d); if (len < 1e-6) return;
    const ref: Vec3 = Math.abs(d[2]) / len < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const cross = (p: Vec3, q: Vec3): Vec3 => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const unit = (p: Vec3): Vec3 => { const l = Math.hypot(...p); return [p[0] / l * r, p[1] / l * r, p[2] / l * r]; };
    const u = unit(cross(d, ref)), v = unit(cross(d, u));
    const base = this.pos.length / 3;
    for (const p of [a, b]) for (const [su, sv] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) this.pos.push(p[0] + u[0] * su + v[0] * sv, p[1] + u[1] * su + v[1] * sv, p[2] + u[2] * su + v[2] * sv);
    for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; this.idx.push(base + i, base + j, base + 4 + j, base + i, base + 4 + j, base + 4 + i); }
  }
  mesh(id: string, color: RGB): SceneMesh { return { id, positions: new Float32Array(this.pos), indices: new Uint32Array(this.idx), color, opacity: 1 }; }
}
class Buckets {
  private m = new Map<string, { b: Bucket; c: RGB }>();
  get(c: RGB): Bucket {
    const k = c.map((x) => x.toFixed(3)).join();
    let e = this.m.get(k); if (!e) this.m.set(k, e = { b: new Bucket(), c });
    return e.b;
  }
  meshes(): SceneMesh[] { return [...this.m].map(([k, e]) => e.b.mesh(k, e.c)); }
}

interface Pane { el: HTMLElement; canvas: HTMLCanvasElement; over: HTMLCanvasElement; scene: SceneRenderer; app: App | null; lit: Set<string> | null; draw(): void; title: HTMLElement }

async function main() {
  const model: Model = await (await fetch("dist/model.json")).json();
  const lay = layout(model);
  const layerColor = new Map(model.layers.map((l) => [l.id, l.color as RGB]));
  const layerIndex = new Map(model.layers.map((l, i) => [l.id, i]));
  const modules = new Map(model.modules.map((m) => [m.id, m]));
  const slByPath = new Map(model.sl.map((s) => [s.path, s]));
  const outE = new Map<string, Edge[]>(), inE = new Map<string, Edge[]>();
  for (const e of model.edges) {
    (outE.get(e.from) ?? outE.set(e.from, []).get(e.from)!).push(e);
    (inE.get(e.to) ?? inE.set(e.to, []).get(e.to)!).push(e);
  }
  const isUp = (e: Edge) => layerIndex.get(modules.get(e.from)!.layer)! < layerIndex.get(modules.get(e.to)!.layer)!;
  const upEdges = model.edges.filter(isUp);
  const managers = model.modules.flatMap((m) => (m.managers ?? []).map((g) => ({ ...g, module: m.id })));

  /** Everything an app touches: its modules, the sl members its script uses, and, when it
   *  reaches LiveScene, the managers and the node types they observe. */
  const litOf = (a: App): Set<string> => {
    const s = new Set<string>(a.modules);
    for (const p of a.sl) { s.add(`sl:${p}`); const parts = p.split("."); for (let n = parts.length - 1; n > 1; n--) s.add(`sl:${parts.slice(0, n).join(".")}`); }
    for (const g of managers) if (s.has(g.module)) { s.add(`manager:${g.name}`); for (const t of g.types) s.add(`type:${t}`); }
    return s;
  };

  const gpu = await initDevice();
  const preferred = navigator.gpu.getPreferredCanvasFormat();
  const srgb = (preferred + "-srgb") as GPUTextureFormat;
  const camera = new VtkCamera();
  const state = { selected: null as string | null, hover: null as string | null, solo: null as string | null, showUp: false, preset: "stack", mode: "layers" as Mode };

  const setPreset = (name: string, layer: string | null = null) => {
    const c: Vec3 = layer ? [0, 0, lay.plates.find((p) => p.layer === layer)!.z] : lay.center;
    const R = layer ? lay.radius * 0.72 : lay.radius;
    const dir: Vec3 = name === "top" ? [0, 0.02, 1] : name === "front" ? [0, 1, 0.04] : [-0.42, 1, 0.42];
    const n = Math.hypot(...dir), dist = R * (name === "stack" ? 4.1 : 3.6);
    camera.focalPoint = [...c] as Vec3;
    camera.position = [c[0] + dir[0] / n * dist, c[1] + dir[1] / n * dist, c[2] + dir[2] / n * dist];
    camera.viewUp = name === "top" ? [0, -1, 0] : [0, 0, 1];
    camera.viewAngle = 30;
    state.preset = name;
    drawAll();
  };

  // ── panes ──
  const panes: Pane[] = [];
  const visible = (t: Tile) => !state.solo || t.layer === state.solo;
  const tileColor = (t: Tile, p: Pane): RGB => {
    let c = layerColor.get(t.layer)!;
    if (t.kind !== "module") c = mix(c, [1, 1, 1], 0.3);
    if (p.lit && !p.lit.has(t.id)) c = mix(c, [0.07, 0.08, 0.11], 0.86);
    if (t.id === state.selected) c = [1, 1, 1];
    else if (t.id === state.hover) c = mix(c, [1, 1, 1], 0.45);
    return c;
  };
  const top = (t: Tile): Vec3 => [(t.min[0] + t.max[0]) / 2, (t.min[1] + t.max[1]) / 2, t.max[2]];
  const bottom = (t: Tile): Vec3 => [(t.min[0] + t.max[0]) / 2, (t.min[1] + t.max[1]) / 2, t.min[2]];

  /** The edges to draw: those of the selection, plus every upward import when asked. */
  const shownEdges = (): { a: string; b: string; c: RGB }[] => {
    const out: { a: string; b: string; c: RGB }[] = [];
    const RED: RGB = [1, 0.22, 0.2];
    const sel = state.selected;
    if (sel && modules.has(sel)) {
      for (const e of outE.get(sel) ?? []) out.push({ a: e.from, b: e.to, c: isUp(e) ? RED : [0.45, 0.72, 1] });
      for (const e of inE.get(sel) ?? []) out.push({ a: e.from, b: e.to, c: isUp(e) ? RED : [1, 0.74, 0.32] });
    }
    if (sel?.startsWith("manager:")) { const g = managers.find((x) => `manager:${x.name}` === sel); for (const t of g?.types ?? []) out.push({ a: sel, b: `type:${t}`, c: [0.8, 0.6, 1] }); }
    if (sel?.startsWith("type:")) for (const g of managers) if (g.types.includes(sel.slice(5))) out.push({ a: `manager:${g.name}`, b: sel, c: [0.8, 0.6, 1] });
    if (state.showUp) for (const e of upEdges) if (e.from !== sel && e.to !== sel) out.push({ a: e.from, b: e.to, c: RED });
    return out;
  };

  const rebuild = (p: Pane) => {
    const bk = new Buckets();
    for (const pl of lay.plates) {
      if (state.solo && pl.layer !== state.solo) continue;
      const c = mix(layerColor.get(pl.layer)!, [0.07, 0.08, 0.11], 0.45), w = 5;
      const [x0, y0] = pl.min, [x1, y1] = pl.max, z0 = pl.min[2], z1 = pl.max[2];
      const b = bk.get(c);
      b.box([x0, y0, z0], [x1, y0 + w, z1]); b.box([x0, y1 - w, z0], [x1, y1, z1]);
      b.box([x0, y0, z0], [x0 + w, y1, z1]); b.box([x1 - w, y0, z0], [x1, y1, z1]);
    }
    for (const g of lay.groups) if (!state.solo || g.layer === state.solo) bk.get(mix(layerColor.get(g.layer)!, [0.07, 0.08, 0.11], 0.8)).box(g.min, g.max);
    for (const t of lay.tiles) if (visible(t)) bk.get(tileColor(t, p)).box(t.min, t.max);
    for (const e of shownEdges()) {
      const a = lay.byId.get(e.a), b = lay.byId.get(e.b);
      if (!a || !b || !visible(a) || !visible(b)) continue;
      const down = a.max[2] > b.max[2];
      bk.get(e.c).rod(a.layer === b.layer ? top(a) : down ? bottom(a) : top(a), a.layer === b.layer ? top(b) : down ? top(b) : bottom(b), 1.6);
    }
    p.scene.setMeshes(bk.meshes());
  };

  const labels = (p: Pane) => {
    const dpr = p.canvas.width / Math.max(1, p.canvas.clientWidth);
    const ctx = p.over.getContext("2d")!, w = p.canvas.width, h = p.canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.textBaseline = "middle";
    for (const pl of lay.plates) {
      if (state.solo && pl.layer !== state.solo) continue;
      const s = camera.worldToDisplay([pl.max[0], pl.max[1], pl.max[2]], w, h);
      if (s.depth <= 0) continue;
      ctx.font = `700 ${17 * dpr}px system-ui, sans-serif`; ctx.textAlign = "left";
      ctx.fillStyle = css(mix(layerColor.get(pl.layer)!, [1, 1, 1], 0.25));
      ctx.fillText(pl.name, s.x + 8 * dpr, s.y);
    }
    const cand: { t: Tile; x: number; y: number; wpx: number; pri: number }[] = [];
    for (const t of lay.tiles) {
      if (!visible(t)) continue;
      const a = camera.worldToDisplay([t.min[0], (t.min[1] + t.max[1]) / 2, t.max[2]], w, h);
      const b = camera.worldToDisplay([t.max[0], (t.min[1] + t.max[1]) / 2, t.max[2]], w, h);
      if (a.depth <= 0 || b.depth <= 0) continue;
      const wpx = Math.abs(a.x - b.x), special = t.id === state.selected || t.id === state.hover;
      const lit = !p.lit || p.lit.has(t.id);
      if (!special && (!lit || wpx < (p.lit ? 26 : 40) * dpr)) continue;
      cand.push({ t, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, wpx, pri: special ? 1e6 : wpx });
    }
    cand.sort((a, b) => b.pri - a.pri);
    ctx.textAlign = "center";
    for (const c of cand.slice(0, 220)) {
      const special = c.t.id === state.selected || c.t.id === state.hover;
      const size = (special ? 15 : Math.max(11, Math.min(14, c.wpx / dpr / 6))) * dpr;
      ctx.font = `${special ? 600 : 500} ${size}px system-ui, sans-serif`;
      let text = c.t.label;
      if (!special) while (text.length > 3 && ctx.measureText(text).width > c.wpx * 0.96) text = text.slice(0, -2) + "…".slice(0, text.endsWith("…") ? 0 : 1);
      if (special) { const m = ctx.measureText(text).width; ctx.fillStyle = "#0b0d12d9"; ctx.fillRect(c.x - m / 2 - 5 * dpr, c.y - size * 0.8, m + 10 * dpr, size * 1.6); }
      ctx.fillStyle = c.t.id === state.selected && !special ? "#000" : special ? "#fff" : "#0b0d12";
      ctx.fillText(text, c.x, c.y);
    }
  };

  const makePane = (host: HTMLElement): Pane => {
    const el = document.createElement("div"); el.className = "pane";
    const canvas = document.createElement("canvas"), over = document.createElement("canvas"), title = document.createElement("div");
    over.className = "over"; title.className = "pane-title";
    el.append(canvas, over, title); host.append(el);
    const ctx = canvas.getContext("webgpu") as GPUCanvasContext;
    ctx.configure({ device: gpu.device, format: preferred, viewFormats: [srgb], alphaMode: "opaque" });
    const scene = new SceneRenderer(gpu, srgb);
    // The scene is all meshes; two pin-point spheres give the ray-march its bounds.
    const r = lay.radius * 1.2;
    scene.build([new FiducialField([{ center: [-r, -r, -r * 0.4], radius: 0.01, color: [0, 0, 0, 0] }, { center: [r, r, lay.center[2] * 2 + r * 0.4], radius: 0.01, color: [0, 0, 0, 0] }])]);
    scene.setBackground(0.045, 0.05, 0.07);
    const p = { el, canvas, over, scene, app: null, lit: null, title } as unknown as Pane;
    const a3d = mountAdaptive3d({
      scene: () => scene, view: () => ctx.getCurrentTexture().createView({ format: srgb }),
      size: () => ({ w: canvas.width, h: canvas.height }),
      setCamera: (s, w, h) => s.setCamera(camera.position, camera.focalPoint, camera.viewUp, camera.viewAngle, w, h),
      gpu, onFrame: () => labels(p),
    });
    p.draw = () => a3d.draw();
    new ResizeObserver(() => {
      const dpr = Math.min(2, devicePixelRatio || 1);
      const w = Math.max(2, Math.floor(el.clientWidth * dpr)), h = Math.max(2, Math.floor(el.clientHeight * dpr));
      if (canvas.width === w && canvas.height === h) return;
      canvas.width = over.width = w; canvas.height = over.height = h; a3d.renderSettled(true); labels(p);
    }).observe(el);

    const at = (e: PointerEvent) => {
      const b = canvas.getBoundingClientRect(), sx = canvas.width / b.width, sy = canvas.height / b.height;
      const q = camera.displayToWorldAtDepth((e.clientX - b.left) * sx, (e.clientY - b.top) * sy, 1, canvas.width, canvas.height);
      const d: Vec3 = [q[0] - camera.position[0], q[1] - camera.position[1], q[2] - camera.position[2]];
      return pickTile(lay.tiles.filter(visible), camera.position as Vec3, d);
    };
    let down: { x: number; y: number } | null = null;
    canvas.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener("pointermove", (e) => {
      if (e.buttons) return;
      const id = at(e)?.id ?? null;
      if (id !== state.hover) { state.hover = id; canvas.style.cursor = id ? "pointer" : ""; redraw(); }
    });
    canvas.addEventListener("pointerup", (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 5) select(at(e)?.id ?? null);
      down = null;
    });
    canvas.addEventListener("pointerleave", () => { if (state.hover) { state.hover = null; redraw(); } });
    attachCameraControls(canvas, camera, { onChange: drawAll });
    panes.push(p);
    return p;
  };
  const redraw = () => { if (state.mode === "stack") for (const p of panes) { rebuild(p); p.draw(); } else if (state.mode === "classes") classes.refresh(); else flat.refresh(); };
  function drawAll() { for (const p of panes) p.draw(); }

  // ── right side: what the selection is, and its code ──
  const usedBy = (id: string) => model.apps.filter((a) => litOf(a).has(id)).map((a) => a.name);
  const link = (id: string, text?: string) => `<a data-sel="${esc(id)}">${esc(text ?? lay.byId.get(id)?.label ?? id)}</a>`;
  const chip = (layer: string) => { const l = model.layers.find((x) => x.id === layer)!; return `<span class="chip" style="background:${css(l.color as RGB)}">${esc(l.name)}</span>`; };
  const list = (title: string, items: string[]) => items.length ? `<h4>${title} <span class="n">${items.length}</span></h4><div class="links">${items.join(" ")}</div>` : "";

  let shownFile = "";
  async function showCode(file: string, line = 1, marks: Map<number, string> = new Map()) {
    const pre = $("code");
    if (file !== shownFile) {
      const res = await fetch("src/" + encodeURI(file));
      const text = res.ok ? await res.text() : `(could not read ${file})`;
      shownFile = file;
      pre.innerHTML = text.split("\n").map((l, i) => `<div id="L${i + 1}"><span class="ln">${i + 1}</span>${esc(l) || " "}</div>`).join("");
      $("code-title").textContent = file;
    }
    for (const d of pre.querySelectorAll(".hit, .go")) { d.classList.remove("hit", "go"); (d as HTMLElement).removeAttribute("data-sel"); }
    for (const [n, id] of marks) { const d = pre.querySelector<HTMLElement>(`#L${n}`); if (d) { d.classList.add("go"); d.dataset.sel = id; } }
    const target = pre.querySelector<HTMLElement>(`#L${line}`);
    if (target) { if (line > 1) target.classList.add("hit"); pre.scrollTop = Math.max(0, target.offsetTop - pre.clientHeight * 0.25); }
  }
  /** Lines of a file that lead somewhere: its imports, and in an sl page each use of sl. */
  const marksFor = (file: string, text?: string): Map<number, string> => {
    const m = new Map<number, string>();
    for (const e of outE.get(file) ?? []) m.set(e.line, e.to);
    if (text && file.endsWith(".html")) text.split("\n").forEach((l, i) => {
      const hit = l.match(/\bsl((?:\.[A-Za-z_]\w*)+)/); if (!hit) return;
      const parts = hit[1].slice(1).split(".");
      for (let n = parts.length; n > 0; n--) { const p = "sl." + parts.slice(0, n).join("."); if (slByPath.has(p)) { m.set(i + 1, `sl:${p}`); break; } }
    });
    return m;
  };

  async function describe() {
    const id = state.selected, info = $("info");
    const t = id ? lay.byId.get(id) : null;
    if (!t) {
      const p = panes.find((x) => x.app) ?? null;
      if (!p?.app) {
        info.innerHTML = `<h3>SlicerLive architecture</h3><p>${model.modules.length} modules, ${model.edges.length} imports, ${model.sl.length} sl members, ${model.nodeTypes.length} node types. Extracted from the code ${esc(model.generated.slice(0, 16).replace("T", " "))}.</p>` +
          `<p>Click a block for its code and its imports. Pick an app to light what it uses, and a second to compare. Click a layer name to see it alone. Hatched blocks are v0: demos from before the shared API.</p>` +
          (model.missing.length ? `<h4>Imports that do not resolve <span class="n">${model.missing.length}</span></h4>` + model.missing.map((m) => `<div class="bad">${esc(m.from)}:${m.line} → ${esc(m.spec)}</div>`).join("") : "");
        return;
      }
      const a = p.app, per = model.layers.map((l) => [l, a.modules.filter((m) => modules.get(m)!.layer === l.id).length] as const).filter(([, n]) => n).reverse();
      info.innerHTML = `<h3>${esc(a.name)}</h3><p>${a.modules.length} modules reached from <code>${esc(a.entry)}</code></p>` +
        `<table>${per.map(([l, n]) => `<tr><td>${chip(l.id)}</td><td class="n">${n}</td></tr>`).join("")}</table>` +
        list("sl members used", a.sl.map((s) => link(`sl:${s}`, s))) +
        (a.missing.length ? `<h4>Imports that do not resolve</h4>` + a.missing.map((m) => `<div class="bad">${esc(m)}</div>`).join("") : "");
      const text = await (await fetch("src/" + encodeURI(a.entry))).text().catch(() => "");
      await showCode(a.entry, 1, marksFor(a.entry, text));
      return;
    }
    const apps = usedBy(t.id), appsHtml = `<h4>Used by</h4><p>${apps.length ? apps.map(esc).join(", ") : "none of the named apps"}</p>`;
    if (t.kind === "module") {
      const m = modules.get(t.id)!;
      const out = (outE.get(t.id) ?? []).map((e) => `<span class="${isUp(e) ? "bad" : ""}">${link(e.to)}</span>`);
      const inn = (inE.get(t.id) ?? []).map((e) => `<span class="${isUp(e) ? "bad" : ""}">${link(e.from)}</span>`);
      info.innerHTML = `<h3>${esc(t.label)}</h3><p><code>${esc(t.id)}</code></p><p>${chip(m.layer)} ${esc(m.kind)}${m.fieldKind ? ` · field kind <code>${esc(m.fieldKind)}</code>` : ""} · ${m.lines} lines${m.gen ? ` · <b>${m.gen}</b>${m.gen === "v0" ? " (a demo from before the shared API)" : ""}` : ""}</p>` + appsHtml +
        (m.exports.length ? `<h4>Exports <span class="n">${m.exports.length}</span></h4>` + m.exports.map((x) => `<div class="exp" data-line="${x.line}" title="${esc(x.doc)}"><i>${esc(x.kind)}</i> ${esc(x.name)}</div>`).join("") : "") +
        list("Imports", out) + list("Imported by", inn);
      await showCode(t.id, 1, marksFor(t.id));
    } else if (t.kind === "sl") {
      const s = slByPath.get(t.id.slice(3))!;
      info.innerHTML = `<h3>${esc(s.path)}${s.call ? "()" : ""}</h3><p>${chip("api")} ${s.call ? "method" : s.readonly ? "read-only" : "property"} · <code>${esc(s.type)}</code></p><p>${esc(s.doc)}</p>` + appsHtml;
      await showCode("api/sl.d.ts", s.line);
    } else if (t.kind === "manager") {
      const g = managers.find((x) => `manager:${x.name}` === t.id)!;
      info.innerHTML = `<h3>${esc(g.name)}</h3><p>${chip("core")} displayable manager (a view: reads nodes, never writes)</p>` + list("Observes node types", g.types.map((x) => link(`type:${x}`))) + appsHtml;
      await showCode(g.module, g.line);
    } else {
      const n = model.nodeTypes.find((x) => `type:${x.name}` === t.id)!;
      info.innerHTML = `<h3>${esc(n.name)}</h3><p>${chip("mrson")} node type</p>` + list("Fields", n.fields.map((f) => `<code>${esc(f)}</code>`)) +
        list("Observed by", managers.filter((g) => g.types.includes(n.name)).map((g) => link(`manager:${g.name}`))) + appsHtml;
    }
  }

  function select(id: string | null) {
    state.selected = id && lay.byId.has(id) ? id : null;
    const t = state.selected ? lay.byId.get(state.selected)! : null;
    if (t && state.solo && t.layer !== state.solo) state.solo = null;
    redraw(); describe(); writeHash();
  }
  $("side").addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-sel], [data-line]");
    if (el?.dataset.sel) select(el.dataset.sel);
    else if (el?.dataset.line) showCode(shownFile, +el.dataset.line, marksFor(shownFile));
  });

  // ── top bar ──
  const appSel = [$<HTMLSelectElement>("appA"), $<HTMLSelectElement>("appB")];
  const opts = model.apps.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join("");
  appSel[0].innerHTML = `<option value="">Whole architecture</option>` + opts;
  appSel[1].innerHTML = `<option value="">No comparison</option>` + opts;
  const first = makePane($("stage"));
  const flat = mountFlat($("flat"), {
    model, litA: () => first.lit, litB: () => (second && appSel[1].value ? second.lit : null),
    litOf: (id) => litOf(model.apps.find((a) => a.id === id)!),
    selected: () => state.selected, select: (id) => select(id),
    solo: () => state.solo, setSolo: (l) => { state.solo = l; syncLegend(); redraw(); },
    edges: shownEdges, isUp, info: (html) => { $("info").innerHTML = html; },
    chooseApp: (id) => { appSel[0].value = id; setMode("layers"); applyApps(); },
  });
  const syncLegend = () => { for (const x of $("legend").children) x.classList.toggle("on", (x as HTMLElement).dataset.layer === state.solo); };
  const classes = mountClassBrowser($("classes"), {
    model, lit: () => first.lit, showCode: (file, line) => { showCode(file, line, marksFor(file)); },
    info: (html) => { $("info").innerHTML = html; }, changed: () => writeHash(),
  });
  function setMode(m: Mode) {
    state.mode = m;
    $("stage").style.display = m === "stack" ? "" : "none";
    $("flat").style.display = m === "stack" || m === "classes" ? "none" : "";
    $("classes").style.display = m === "classes" ? "" : "none";
    if (m === "classes") { for (const b of document.querySelectorAll<HTMLElement>("[data-mode]")) b.classList.toggle("on", b.dataset.mode === m); $("presets").style.display = "none"; classes.show(); writeHash(); return; }
    $("presets").style.display = m === "stack" ? "" : "none";
    for (const b of document.querySelectorAll<HTMLElement>("[data-mode]")) b.classList.toggle("on", b.dataset.mode === m);
    if (m !== "stack") flat.show(m); else { for (const p of panes) rebuild(p); requestAnimationFrame(drawAll); }
    writeHash();
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-mode]")) b.onclick = () => setMode(b.dataset.mode as Mode);
  let second: Pane | null = null;
  const setApp = (p: Pane, id: string) => {
    p.app = model.apps.find((a) => a.id === id) ?? null; p.lit = p.app ? litOf(p.app) : null;
    p.title.textContent = p.app ? p.app.name : "";
  };
  const applyApps = () => {
    setApp(first, appSel[0].value);
    if (appSel[1].value && !second) second = makePane($("stage"));
    if (second) { setApp(second, appSel[1].value); second.el.style.display = appSel[1].value ? "" : "none"; }
    redraw(); describe(); writeHash();
  };
  for (const s of appSel) s.onchange = applyApps;
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-preset]")) b.onclick = () => { state.solo = null; redraw(); setPreset(b.dataset.preset!); };
  const up = $<HTMLInputElement>("up");
  $("upLabel").textContent = `Upward imports (${upEdges.length})`;
  up.onchange = () => { state.showUp = up.checked; redraw(); };
  $("legend").innerHTML = [...model.layers].reverse().map((l) => `<button data-layer="${l.id}"><span class="sw" style="background:${css(l.color as RGB)}"></span>${esc(l.name)}</button>`).join("");
  $("legend").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-layer]"); if (!b) return;
    state.solo = state.solo === b.dataset.layer ? null : b.dataset.layer!;
    syncLegend();
    redraw(); if (state.mode === "stack") setPreset(state.solo ? "top" : "stack", state.solo);
  });
  const find = $<HTMLInputElement>("find");
  find.oninput = () => {
    const q = find.value.trim().toLowerCase(); if (q.length < 2) return;
    if (state.mode === "classes") { classes.find(q); return; }
    const hit = lay.tiles.find((t) => t.label.toLowerCase() === q) ?? lay.tiles.find((t) => t.label.toLowerCase().startsWith(q)) ?? lay.tiles.find((t) => t.id.toLowerCase().includes(q));
    if (hit) select(hit.id);
  };

  // ── the address carries the view, so a link reopens it ──
  const writeHash = () => {
    const h = new URLSearchParams();
    if (state.mode !== "layers") h.set("mode", state.mode);
    if (appSel[0].value) h.set("app", appSel[0].value);
    if (appSel[1].value) h.set("vs", appSel[1].value);
    if (state.selected) h.set("sel", state.selected);
    const cs = classes.state(); if (state.mode === "classes" && cs.type) { h.set("cls", cs.type); if (cs.member) h.set("mem", cs.member); }
    history.replaceState(null, "", "#" + h.toString());
  };
  const h = new URLSearchParams(location.hash.slice(1));
  appSel[0].value = h.get("app") ?? ""; appSel[1].value = h.get("vs") ?? "";
  setPreset("stack");
  applyApps();
  const cls0 = h.get("cls"), mem0 = h.get("mem");
  setMode((h.get("mode") as Mode) ?? "layers");
  if (cls0) classes.show().then(() => classes.select(cls0, mem0));
  if (h.get("sel")) select(h.get("sel"));

  (globalThis as unknown as { __explorer: unknown }).__explorer = {
    state: () => ({
      modules: model.modules.length, tiles: lay.tiles.length, layoutHash: layoutHash(lay), selected: state.selected, hover: state.hover, solo: state.solo,
      panes: panes.map((p) => ({ app: p.app?.id ?? null, lit: p.lit?.size ?? null, w: p.canvas.width, h: p.canvas.height })),
      edges: shownEdges().length, upward: upEdges.length, codeFile: shownFile,
      codeHit: +(document.querySelector("#code .hit")?.id.slice(1) ?? 0),
    }),
    select, setPreset, setMode, flat, classes, mode: () => state.mode,
    /** Where a block's top centre falls in the first pane, in CSS pixels from the page corner. */
    screenOf: (id: string) => {
      const t = lay.byId.get(id); if (!t) return null;
      const c = first.canvas, b = c.getBoundingClientRect(), s = camera.worldToDisplay(top(t), c.width, c.height);
      return { x: b.left + s.x * b.width / c.width, y: b.top + s.y * b.height / c.height };
    },
    model, layout: lay,
  };
  $("status").textContent = "";
}
main().catch((e) => { document.getElementById("status")!.textContent = String(e?.message ?? e); console.error(e); });
