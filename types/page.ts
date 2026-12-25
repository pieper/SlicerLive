// The page: an editor for definitions, the class browser over what is defined, and a scene to
// try the classes on. The compiler is fetched as a script and everything is defined from text.
import { LiveScene } from "../render/livescene.ts";
import type { Op } from "../render/liveops.ts";
import { mountClassBrowser } from "../explorer/classbrowser.ts";
import type { Model } from "../explorer/extract.ts";
import { type DefineResult, type Issue, type SceneNode, TypeRegistry } from "./registry.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const text = async (url: string) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.text(); };
const ms = (n: number) => `${n < 10 ? n.toFixed(1) : n.toFixed(0)} ms`;

const t0 = performance.now();
await new Promise<void>((ok, no) => { const s = document.createElement("script"); s.src = "dist/typescript.js"; s.onload = () => ok(); s.onerror = () => no(new Error("compiler did not load")); document.head.append(s); });
const tCompiler = performance.now() - t0;
// deno-lint-ignore no-explicit-any
const tsc = (globalThis as any).ts;
const CORE = ["markup", "segmentation", "interaction"];
const [libs, prelude, example, ...core] = await Promise.all([text("dist/libs.json").then(JSON.parse), text("prelude.d.ts"), text("examples/lnq-lesion.ts"), ...CORE.map((n) => text(`core/${n}.ts`))]);
const tFetched = performance.now() - t0;

const reg = new TypeRegistry(tsc, libs, prelude);
const coreMs: number[] = [];
for (const src of core) { const r = reg.define(src, { layer: "core" }); if (!r.ok) throw new Error(JSON.stringify(r.diagnostics)); coreMs.push(r.ms.total); }
const live = new LiveScene(location.href, []);
const scene = reg.attach(live, { share: true });
const timings = { compilerLoad: tCompiler, fetched: tFetched, coreFirst: coreMs[0], coreRest: coreMs.slice(1), defines: [] as { unit: string; ok: boolean; check: number; install: number }[] };
$("status").textContent = `compiler ready in ${ms(tCompiler)} · first definition ${ms(coreMs[0])} (reads the standard library), then ${coreMs.slice(1).map(ms).join(", ")} · ${reg.types.size} core types`;

// ── editor ───────────────────────────────────────────────────────────────────
const src = $<HTMLTextAreaElement>("src"), unitSel = $<HTMLSelectElement>("unit");
const NEW = "(new unit)";
let editing = NEW;
function drawUnits() {
  unitSel.innerHTML = [NEW, ...[...reg.units.keys()].filter((u) => u !== "prelude"), "prelude"].map((u) => `<option ${u === editing ? "selected" : ""}>${esc(u)}</option>`).join("");
}
function edit(unit: string, line?: number) {
  if (unit !== editing) { editing = unit; src.value = unit === NEW ? "" : reg.units.get(unit)?.source ?? ""; }
  src.readOnly = unit === "prelude";
  drawUnits();
  if (line) {
    const lines = src.value.split("\n"), from = lines.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    src.focus(); src.setSelectionRange(from, from + (lines[line - 1]?.length ?? 0));
    src.scrollTop = Math.max(0, (line - 4) * 19.5);
  }
}
unitSel.onchange = () => edit(unitSel.value);

function report(r: DefineResult) {
  timings.defines.push({ unit: r.unit, ok: r.ok, check: r.ms.check, install: r.ms.install });
  $("timing").textContent = r.ok ? `checked in ${ms(r.ms.check)}, installed in ${ms(r.ms.install)}` : `refused after ${ms(r.ms.check)}`;
  const rows = r.diagnostics.map((d) => `<div class="d" data-unit="${esc(d.unit)}" data-line="${d.line}"><b>${esc(d.unit)}:${d.line}:${d.col}</b> ${esc(d.message)}</div>`);
  if (r.ok) {
    rows.unshift(`<div class="${r.diagnostics.length ? "warn" : "ok"}">${r.defined.map((d) => `${esc(d.name)}: ${d.change === "new" ? "new class" : d.change === "methods" ? "methods replaced; existing nodes use them now" : `fields changed, now version ${d.version}`}`).join(" · ") || "defined (no classes)"}${r.diagnostics.length ? " — installed with type errors; its commands are validated as they run" : ""}</div>`);
    for (const x of r.invalid) rows.push(`<div class="warn">${esc(x.id)} no longer fits: ${esc(x.issues.map((i) => `${i.path} ${i.message}`).join("; "))}</div>`);
  }
  $("diag").innerHTML = rows.join("");
}
function define(check: boolean) {
  if (editing === "prelude") return;
  const r = reg.define(src.value, { unit: editing === NEW ? undefined : editing, check, layer: reg.units.get(editing)?.layer });
  report(r);
  if (r.ok) { editing = r.unit; drawUnits(); drawNewTypes(); drawNodes(); void classes.reload(); }
  return r;
}
$("define").onclick = () => define(true);
$("unchecked").onclick = () => define(false);
src.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && (e.key === "s" || e.key === "Enter")) { e.preventDefault(); define(true); } });
$("diag").onclick = (e) => { const d = (e.target as HTMLElement).closest<HTMLElement>(".d"); if (d) edit(d.dataset.unit!, +d.dataset.line!); };

// ── class browser ────────────────────────────────────────────────────────────
const layerOf = (file: string) => file === "prelude.d.ts" ? "prelude" : reg.units.get(file.replace(/^units\/|\.ts$/g, ""))?.layer === "core" ? "core" : "runtime";
const model = {
  layers: [
    { id: "prelude", name: "Vocabulary", blurb: "", color: [0.55, 0.6, 0.7] },
    { id: "core", name: "Core node types", blurb: "", color: [0.44, 0.69, 1] },
    { id: "runtime", name: "Defined in this page", blurb: "", color: [1, 0.82, 0.4] },
  ], modules: [],
} as unknown as Model;
const classes = mountClassBrowser($("classes"), {
  model, lit: () => null, layerOf,
  showCode: (file, line) => edit(file === "prelude.d.ts" ? "prelude" : file.replace(/^units\/|\.ts$/g, ""), line),
  info: (html) => { $("info").innerHTML = html; },
  changed: () => {},
  classes: () => reg.classModel(),
  live: () => scene.live("this scene"),
});

// ── scene ────────────────────────────────────────────────────────────────────
let selected: string | null = null;
const opLog: { op: Op; why?: ReturnType<TypeRegistry["explain"]>; issues?: Issue[]; error?: string }[] = [];
function drawNewTypes() {
  const cur = $<HTMLSelectElement>("newType").value || "LnqLesion";
  const names = [...reg.types.values()].filter((t) => !t.desc.abstract).map((t) => t.name);
  $("newType").innerHTML = names.map((n) => `<option ${n === cur ? "selected" : ""}>${esc(n)}</option>`).join("");
}
function drawNodes() {
  const rows = [...live.nodes.values()].filter((n) => n.type !== "typeDefinition").map((n) => {
    const t = reg.typeOf(n), { id, type: _t, subtype: _s, ...rest } = n as Record<string, unknown>;
    return `<div class="row ${id === selected ? "on" : ""}" data-id="${esc(String(id))}"><span class="cls">${esc(t?.name ?? n.type)}</span> ${esc(String(id))} <code>${esc(JSON.stringify(rest))}</code></div>`;
  });
  $("nodes").innerHTML = `<h4 class="t">Nodes <span class="n">${rows.length}</span></h4>${rows.join("") || `<span class="n">none yet</span>`}`;
}
function drawOps() {
  const rows = opLog.slice(-60).reverse().map((e) => {
    const o = e.op, body = o.op === "cmd" ? `${o.id}.${o.cmd}(${JSON.stringify(o.args ?? {})})` : o.op === "patch" ? `${o.id} ${o.path} = ${JSON.stringify(o.value)}` : o.op === "put" ? `${o.id} ${(o.node as { subtype?: string }).subtype ?? o.node.type}` : o.id;
    const why = e.why && e.why.member ? ` → <a data-optype="units/${esc(e.why.unit)}.ts#${esc(e.why.type)}" data-opmember="${esc(e.why.member)}">${esc(e.why.type)}.${esc(e.why.member)}</a>` : "";
    const bad = e.issues ? ` — refused: ${esc(e.issues.map((i) => `${i.path} ${i.message}`).join("; "))}` : e.error ? ` — ${esc(e.error)}` : "";
    return `<div class="op ${e.issues || e.error ? "bad" : ""}"><span class="k">${o.op}</span><code>${esc(body)}</code>${why}${bad}</div>`;
  });
  $("ops").innerHTML = `<h4 class="t">Ops <span class="n">${opLog.length}</span></h4>${rows.join("") || `<span class="n">every change to the scene appears here, with the declaration it exercises</span>`}`;
}
live.subscribe((c) => {
  if (c.type === "typeDefinition") return;
  if (c.op) opLog.push({ op: c.op, why: c.op.op === "del" ? undefined : reg.explain(c.op, scene) });
  if (c.kind === "remove" && c.id === selected) selected = null; // the selection was deleted under us
  drawNodes(); drawOps(); classes.refresh();
});
const node = () => selected ? scene.get(selected) as (SceneNode & Record<string, (...a: unknown[]) => void>) | undefined : undefined;
const attempt = (label: string, f: () => void) => { try { f(); } catch (e) { opLog.push({ op: { op: "cmd", id: selected ?? "", cmd: label }, error: (e as Error).message.split("\n").join(" ") }); drawOps(); } };
$("nodes").onclick = (e) => { const r = (e.target as HTMLElement).closest<HTMLElement>(".row"); if (r) { selected = r.dataset.id!; drawNodes(); } };
$("ops").onclick = (e) => { const a = (e.target as HTMLElement).closest<HTMLElement>("a[data-optype]"); if (a) classes.select(a.dataset.optype!, a.dataset.opmember!); };
$("new").onclick = () => attempt("create", () => { selected = scene.create($<HTMLSelectElement>("newType").value).id; drawNodes(); });
$("point").onclick = () => attempt("addControlPoint", () => { const n = node(); if (n) n.addControlPoint([Math.round(Math.random() * 40), Math.round(Math.random() * 40), 0]); });
$("accept").onclick = () => attempt("accept", () => { const n = node(); if (!n) return; if (typeof n.accept !== "function") throw new Error(`${n.constructor.name} has no accept()`); n.accept(); });
$("del").onclick = () => attempt("delete", () => node()?.delete());
$("peer").onclick = () => {
  const n = node(); if (!n) return;
  const op: Op = { op: "patch", id: n.id, path: "#/controlPoints", value: [{ position: [1, 2] }], origin: "peer" };
  const issues = scene.receive(op);
  opLog.push({ op, issues: issues.length ? issues : undefined }); drawOps();
};

src.value = example; drawUnits(); drawNewTypes(); drawNodes(); drawOps();
await classes.show();
Object.assign(globalThis, { __types: { reg, scene, live, classes, timings, edit, define, state: () => ({ types: [...reg.types.keys()], units: [...reg.units.keys()], nodes: live.nodes.size, ops: opLog.length, editing, selected, diag: $("diag").textContent, timing: $("timing").textContent, browser: classes.state() }) } });
