/// <reference lib="dom" />
// The class browser: the code seen as types and their members, not as files.
//
// Four narrowing columns in the manner of the Smalltalk System Browser (layer, type, member
// group, member), and under them the "who answers what" table of the protocol in view: one row
// per implementor, one column per member. In this codebase an implementor is a class, or an
// object literal handed to a function (an options or hooks object) which is how each app
// overrides behaviour, so both are rows. Senders and implementors are listed beside the code.
// With a capture of a running app (live.ts) a fifth source appears: the classes and instances
// that exist at run time, including classes made at run time and per-instance overrides.
import type { Model } from "./extract.ts";
import type { ClassModel, Maker, Member, TypeDecl } from "./classes.ts";
import type { LiveModel } from "./probe.ts";

export interface ClassCtx {
  model: Model;
  /** Module ids the chosen app reaches, or null for the whole architecture. */
  lit: () => Set<string> | null;
  showCode: (file: string, line: number) => void;
  info: (html: string) => void;
  changed: () => void;
  /** Supply the class model directly (types defined in this page) instead of dist/classes.json. */
  classes?: () => ClassModel;
  /** Supply what is alive directly instead of dist/live.json. */
  live?: () => LiveModel | null;
  /** The layer of a file the architecture model does not list. */
  layerOf?: (file: string) => string | undefined;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const short = (id: string) => id.split("#").pop()!;
const GLYPH: Record<string, string> = { class: "■", protocol: "◇", record: "▫" };

const STYLE = `
.cb { position:absolute; inset:0; display:grid; grid-template-rows:minmax(180px,44%) 1fr; }
.cb-cols { display:grid; grid-template-columns: 0.8fr 1.3fr 0.9fr 1.2fr; min-height:0; border-bottom:1px solid var(--line); }
.cb-col { min-height:0; overflow:auto; border-right:1px solid var(--line); }
.cb-col h5 { position:sticky; top:0; margin:0; padding:5px 10px; background:var(--panel); color:var(--dim); font-size:12px; font-weight:600; text-transform:uppercase; letter-spacing:.04em; border-bottom:1px solid var(--line); display:flex; gap:10px; align-items:center; z-index:1; }
.cb-col h5 label { text-transform:none; letter-spacing:0; font-weight:400; }
.cb-row { padding:3px 10px; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-size:14px; }
.cb-row:hover { background:#1a2030; } .cb-row.on { background:#2b4a75; color:#fff; }
.cb-row.dim { opacity:.38; } .cb-row .n { float:right; margin-left:8px; }
.cb-row .g { display:inline-block; width:1.2em; } .cb-row .tag { color:var(--dim); font-size:12px; margin-left:6px; }
.cb-row.priv { color:var(--dim); } .cb-row.dyn { color:#ffd166; } .cb-row.over { box-shadow: inset 3px 0 0 #ffd166; }
.cb-rel { min-height:0; overflow:auto; padding:8px 12px; }
.cb-rel h4 { margin:0 0 6px; font-size:15px; } .cb-rel h4 small { color:var(--dim); font-weight:400; margin-left:8px; }
.cb-chips { margin:0 0 8px; display:flex; flex-wrap:wrap; gap:4px 6px; align-items:center; color:var(--dim); font-size:13px; }
.cb-chips a { color:var(--text); background:#1a1f2a; border:1px solid var(--line); border-radius:10px; padding:0 8px; cursor:pointer; } .cb-chips a:hover { border-color:var(--accent); }
.cb-tabs a { margin-right:6px; }
.cb-tabs a.on { border-color:var(--accent); color:#fff; }
table.cb-m { border-collapse:collapse; font-size:13px; }
table.cb-m th.c { height:118px; vertical-align:bottom; padding:0; font-weight:400; }
table.cb-m th.c div { width:22px; transform: translate(4px,-4px) rotate(-55deg); transform-origin:left bottom; white-space:nowrap; cursor:default; }
table.cb-m th.c.opt div { color:var(--dim); } table.cb-m th.c.on div { color:#fff; font-weight:600; }
table.cb-m th.r { text-align:left; font-weight:400; padding:1px 12px 1px 0; white-space:nowrap; cursor:pointer; max-width:340px; overflow:hidden; text-overflow:ellipsis; }
table.cb-m th.r:hover { color:var(--accent); } table.cb-m tr.on th.r { color:#fff; font-weight:600; } table.cb-m tr.dim { opacity:.35; }
table.cb-m th.r small { color:var(--dim); }
table.cb-m td { width:22px; height:20px; padding:1px; }
table.cb-m td i { display:block; width:18px; height:16px; border-radius:3px; }
table.cb-m td.y i { background:var(--c); cursor:pointer; } table.cb-m td.n i { border:1px solid #2a3040; } table.cb-m td.miss i { border:1px solid #ff6b6b; }
table.cb-m td.sel i { outline:2px solid #fff; }
table.cb-m tr.sep td, table.cb-m tr.sep th { padding-top:8px; color:var(--dim); font-size:12px; text-align:left; text-transform:uppercase; letter-spacing:.04em; }
.cb-live { color:#7ee787; }
`;

export function mountClassBrowser(host: HTMLElement, ctx: ClassCtx) {
  let cm: ClassModel | null = null, live: LiveModel | null = null;
  let byId = new Map<string, TypeDecl>();
  const subs = new Map<string, TypeDecl[]>(), literals = new Map<string, Maker[]>(), makersOf = new Map<string, Maker[]>(), heldBy = new Map<string, { type: string; member: string }[]>();
  const refsTo = new Map<string, ClassModel["refs"]>();
  const st = { layer: "" as string, type: null as string | null, group: "all", member: null as string | null, records: false, tree: true, proto: null as string | null, liveCls: null as string | null };
  const layerOfFile = new Map(ctx.model.modules.map((m) => [m.id, m.layer])); layerOfFile.set("api/sl.d.ts", "api");
  const layerOf = (t: TypeDecl) => layerOfFile.get(t.file) ?? ctx.layerOf?.(t.file) ?? "app";
  const color = (layer: string) => { const c = ctx.model.layers.find((l) => l.id === layer)?.color ?? [0.6, 0.6, 0.6]; return `rgb(${c.map((x) => Math.round(x * 255)).join(",")})`; };

  const style = document.createElement("style"); style.textContent = STYLE; document.head.append(style);
  host.innerHTML = `<div class="cb"><div class="cb-cols"><div class="cb-col" data-col="cat"></div><div class="cb-col" data-col="type"></div><div class="cb-col" data-col="group"></div><div class="cb-col" data-col="member"></div></div><div class="cb-rel"></div></div>`;
  const col = (n: string) => host.querySelector<HTMLElement>(`[data-col=${n}]`)!;
  const relEl = host.querySelector<HTMLElement>(".cb-rel")!;

  async function load(again = false) {
    if (cm && !again) return;
    cm = ctx.classes ? ctx.classes() : await (await fetch("dist/classes.json")).json() as ClassModel;
    byId = new Map(cm.types.map((t) => [t.id, t]));
    for (const m of [subs, literals, makersOf, heldBy, refsTo]) m.clear();
    const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => { (m.get(k) ?? m.set(k, []).get(k)!).push(v); };
    for (const t of cm.types) {
      for (const s of [...t.extends, ...t.implements]) if (byId.has(s)) push(subs, s, t);
      for (const h of t.has) push(heldBy, h.type, { type: t.id, member: h.member });
    }
    for (const m of cm.makers) { push(makersOf, m.type, m); if (m.how === "literal") push(literals, m.type, m); }
    for (const r of cm.refs) push(refsTo, r.to, r);
    if (ctx.live) live = ctx.live();
    else try { const r = await fetch("dist/live.json"); if (r.ok) live = await r.json(); } catch { /* no capture yet */ }
  }

  const inApp = (file: string) => { const l = ctx.lit(); return !l || l.has(file); };
  const shown = (t: TypeDecl) => (st.records || t.role !== "record") && (!st.layer || layerOf(t) === st.layer);
  const implCount = (t: TypeDecl) => (subs.get(t.id)?.length ?? 0) + new Set((literals.get(t.id) ?? []).map((m) => m.in)).size;
  const liveCount = (t: TypeDecl) => live?.classes.find((c) => c.name === t.name || c.name === "_" + t.name)?.count ?? 0;
  /** The declared class behind a run-time class name (the bundler may prefix an underscore). */
  const knownClass = (n: string) => cm!.types.find((t) => t.kind === "class" && (t.name === n || "_" + t.name === n));

  // ── columns ──
  function drawCats() {
    const n = (layer: string) => cm!.types.filter((t) => (st.records || t.role !== "record") && (!layer || layerOf(t) === layer)).length;
    const rows = [`<div class="cb-row ${st.layer === "" ? "on" : ""}" data-layer=""><span class="n">${n("")}</span>All layers</div>`];
    for (const l of [...ctx.model.layers].reverse()) rows.push(`<div class="cb-row ${st.layer === l.id ? "on" : ""}" data-layer="${l.id}"><span class="n">${n(l.id)}</span><span class="g" style="color:${color(l.id)}">●</span>${esc(l.name)}</div>`);
    if (live) rows.push(`<div class="cb-row cb-live ${st.layer === "live" ? "on" : ""}" data-layer="live"><span class="n">${live.classes.length}</span><span class="g">▶</span>Running: ${esc(live.title)}</div>`);
    col("cat").innerHTML = `<h5>Layer</h5>` + rows.join("");
  }
  function typeRow(t: TypeDecl, depth: number) {
    const k = implCount(t), lv = liveCount(t);
    return `<div class="cb-row ${t.id === st.type ? "on" : ""} ${inApp(t.file) ? "" : "dim"} ${t.dynamic ? "dyn" : ""}" data-type="${esc(t.id)}" style="padding-left:${10 + depth * 16}px" title="${esc(t.file)}:${t.line}">` +
      `<span class="n">${lv ? `<span class="cb-live">${lv}▶</span> ` : ""}${k || ""}</span><span class="g" style="color:${color(layerOf(t))}">${GLYPH[t.role]}</span>${esc(t.name)}${t.dynamic ? `<span class="tag">run time</span>` : ""}</div>`;
  }
  function drawTypes() {
    const head = `<h5>Type <label><input type="checkbox" data-opt="tree" ${st.tree ? "checked" : ""}>hierarchy</label><label><input type="checkbox" data-opt="records" ${st.records ? "checked" : ""}>data records</label></h5>`;
    if (st.layer === "live" && live) {
      col("type").innerHTML = `<h5>Classes alive in ${esc(live.title)}</h5>` + live.classes.map((c) => {
        const known = knownClass(c.name);
        return `<div class="cb-row ${c.name === st.liveCls ? "on" : ""} ${known ? "" : "dyn"}" data-live="${esc(c.name)}"><span class="n">${c.count}</span><span class="g">■</span>${esc(c.name)}${known ? "" : `<span class="tag">not in the source model</span>`}${c.overrides ? `<span class="tag">${c.overrides} per-instance override${c.overrides > 1 ? "s" : ""}</span>` : ""}</div>`;
      }).join("");
      return;
    }
    const vis = cm!.types.filter(shown).sort((a, b) => a.name.localeCompare(b.name));
    let rows: string[] = [];
    if (st.tree) {
      const hasSuper = (t: TypeDecl) => [...t.extends, ...t.implements].some((s) => byId.has(s));
      const emit = (t: TypeDecl, d: number, seen: Set<string>) => {
        rows.push(typeRow(t, d)); if (seen.has(t.id)) return; seen.add(t.id);
        for (const s of [...(subs.get(t.id) ?? [])].sort((a, b) => a.name.localeCompare(b.name))) emit(s, d + 1, seen);
      };
      const roots = vis.filter((t) => !hasSuper(t));
      for (const t of roots.filter((t) => implCount(t)).sort((a, b) => implCount(b) - implCount(a))) emit(t, 0, new Set());
      for (const t of roots.filter((t) => !implCount(t))) rows.push(typeRow(t, 0));
    } else rows = vis.map((t) => typeRow(t, 0));
    col("type").innerHTML = head + rows.join("");
  }
  const groupsOf = (t: TypeDecl): { id: string; name: string; members: Member[] }[] => {
    const g: { id: string; name: string; members: Member[] }[] = [{ id: "all", name: "everything", members: t.members }];
    const add = (id: string, name: string, f: (m: Member) => boolean) => { const members = t.members.filter(f); if (members.length) g.push({ id, name, members }); };
    if (t.kind === "class") {
      add("ctor", "construction", (m) => m.kind === "constructor");
      for (const from of [...new Set(t.members.map((m) => m.from).filter(Boolean))] as string[]) add(`as:${from}`, `as ${short(from)}`, (m) => m.from === from);
      add("own", "own behaviour", (m) => !m.from && !m.static && m.vis === "public" && m.kind !== "property" && m.kind !== "constructor");
      add("state", "state", (m) => !m.from && !m.static && m.vis === "public" && m.kind === "property");
      add("private", "private", (m) => m.vis !== "public" && !m.static);
      add("static", "class side", (m) => !!m.static);
    } else {
      add("req", "required behaviour", (m) => m.kind === "method" && !m.optional);
      add("opt", "optional behaviour", (m) => m.kind === "method" && !!m.optional);
      add("data", "data", (m) => m.kind !== "method");
    }
    return g;
  };
  function drawGroups() {
    const t = st.type ? byId.get(st.type) : null;
    if (st.layer === "live" && live) {
      const c = live.classes.find((x) => x.name === st.liveCls);
      col("group").innerHTML = `<h5>Prototype chain</h5>` + (c ? c.chain.map((lv, i) => `<div class="cb-row ${st.group === String(i) ? "on" : ""}" data-group="${i}"><span class="n">${lv.own.length}</span>${"· ".repeat(i)}${esc(lv.name)}</div>`).join("") +
        (c.overridden.length ? `<div class="cb-row over ${st.group === "inst" ? "on" : ""}" data-group="inst"><span class="n">${c.overridden.length}</span>replaced on an instance</div>` : "") : "");
      return;
    }
    col("group").innerHTML = `<h5>Members of</h5>` + (t ? groupsOf(t).map((g) => `<div class="cb-row ${g.id === st.group ? "on" : ""}" data-group="${esc(g.id)}"><span class="n">${g.members.length}</span>${esc(g.name)}</div>`).join("") : "");
  }
  function drawMembers() {
    if (st.layer === "live" && live) {
      const c = live.classes.find((x) => x.name === st.liveCls);
      const names = !c ? [] : st.group === "inst" ? c.overridden : c.chain[+st.group || 0]?.own ?? [];
      const shadow = new Set(c && st.group !== "inst" ? c.chain.slice(0, +st.group || 0).flatMap((l) => l.own) : []);
      col("member").innerHTML = `<h5>Defined here</h5>` + names.map((n) => `<div class="cb-row ${shadow.has(n) ? "priv" : ""}" data-livemem="${esc(n)}">${esc(n)}${shadow.has(n) ? `<span class="tag">overridden below</span>` : ""}</div>`).join("");
      return;
    }
    const t = st.type ? byId.get(st.type) : null;
    const g = t ? groupsOf(t).find((x) => x.id === st.group) ?? groupsOf(t)[0] : null;
    col("member").innerHTML = `<h5>Member</h5>` + (g ? g.members.map((m) =>
      `<div class="cb-row ${m.name === st.member ? "on" : ""} ${m.vis !== "public" ? "priv" : ""}" data-member="${esc(m.name)}" title="${esc(m.sig)}"><span class="g">${m.kind === "method" ? "ƒ" : m.kind === "constructor" ? "✦" : m.kind === "accessor" ? "⇄" : "·"}</span>${esc(m.name)}${m.optional ? "?" : ""}` +
      `${m.from ? `<span class="tag">${esc(short(m.from))}</span>` : ""}${m.static ? `<span class="tag">static</span>` : ""}</div>`).join("") : "");
  }

  // ── the table under the columns: who answers which member of a protocol ──
  const protocolsOf = (t: TypeDecl): TypeDecl[] => {
    if (t.kind === "interface") return [t];
    const out: TypeDecl[] = [], walk = (x: TypeDecl) => { for (const s of [...x.implements, ...x.extends]) { const p = byId.get(s); if (p && !out.includes(p)) { out.push(p); walk(p); } } };
    walk(t); return out;
  };
  const a = (attrs: string, text: string) => `<a ${attrs}>${esc(text)}</a>`;
  const tlink = (id: string) => byId.has(id) ? a(`data-cls="${esc(id)}"`, short(id)) : esc(id);
  function drawRel() {
    const t = st.type ? byId.get(st.type) : null;
    if (st.layer === "live" && live) { relEl.innerHTML = liveRel(); return; }
    if (!t) {
      const c = (r: string) => cm!.types.filter((x) => x.role === r).length;
      relEl.innerHTML = `<h4>The code as types</h4><p>${c("class")} classes, ${c("protocol")} protocols (interfaces with behaviour), ${c("record")} data records, resolved with the TypeScript checker.</p>` +
        `<p>Only ${cm!.types.filter((x) => x.kind === "class" && x.extends.length).length} classes use <code>extends</code> (${[...new Set(cm!.types.filter((x) => x.kind === "class").flatMap((x) => x.extends).map(short))].join(", ")}). The hierarchy is protocols and what implements them: a class, or an object of functions passed in by an app. Pick a protocol to see who answers each of its members.</p>`;
      return;
    }
    const chips = (label: string, items: string[]) => items.length ? `<div class="cb-chips">${label} ${items.join("")}</div>` : "";
    const holds = t.has.map((h) => a(`data-cls="${esc(h.type)}" title="${esc(h.member)}"`, `${short(h.type)}${h.many ? " ×n" : ""}`));
    const held = [...new Map((heldBy.get(t.id) ?? []).map((h) => [h.type, h])).values()].map((h) => a(`data-cls="${esc(h.type)}" title="in ${esc(h.member)}"`, short(h.type)));
    const made = (makersOf.get(t.id) ?? []).filter((m) => m.how !== "literal").slice(0, 40).map((m) => a(`data-at="${esc(m.file)}:${m.line}" title="${esc(m.file)}:${m.line}"`, `${m.how === "new" ? "new in" : "returned by"} ${short(m.in).replace(/^.*\//, "")}`));
    const protos = protocolsOf(t);
    const p = protos.find((x) => x.id === st.proto) ?? protos[0];
    let html = `<h4>${GLYPH[t.role]} ${esc(t.name)}<small>${esc(t.role)} · ${esc(t.file)}:${t.line}</small></h4>` +
      chips("is a", [...t.extends, ...t.implements].map(tlink)) + chips("holds", holds) + chips("held by", held) + chips("made", made);
    if (p) {
      if (protos.length > 1) html += `<div class="cb-chips cb-tabs">protocol ${protos.map((x) => `<a data-proto="${esc(x.id)}" class="${x === p ? "on" : ""}">${esc(x.name)}</a>`).join("")}</div>`;
      html += matrix(p, t);
    }
    relEl.innerHTML = html;
  }
  function matrix(p: TypeDecl, sel: TypeDecl) {
    const cols = [...p.members.filter((m) => !m.optional), ...p.members.filter((m) => m.optional)];
    const classes = [...(subs.get(p.id) ?? [])].sort((x, y) => x.name.localeCompare(y.name));
    const lits = new Map<string, { m: Maker; keys: Set<string>; n: number }>();
    for (const m of literals.get(p.id) ?? []) { const e = lits.get(m.in) ?? lits.set(m.in, { m, keys: new Set(), n: 0 }).get(m.in)!; e.n++; for (const k of m.keys ?? []) e.keys.add(k); }
    if (!classes.length && !lits.size) return `<p class="n">Nothing implements ${esc(p.name)} as a class or a typed object literal.</p>`;
    const head = `<tr><th></th>${cols.map((m) => `<th class="c ${m.optional ? "opt" : ""} ${sel.id === p.id && st.member === m.name ? "on" : ""}" title="${esc(m.sig)}"><div>${esc(m.name)}${m.optional ? "?" : ""}</div></th>`).join("")}</tr>`;
    const rowC = classes.map((c) => `<tr class="${c.id === sel.id ? "on" : ""} ${inApp(c.file) ? "" : "dim"}"><th class="r" data-cls="${esc(c.id)}">■ ${esc(c.name)}</th>${cols.map((m) => {
      const has = c.members.some((x) => x.name === m.name);
      return `<td class="${has ? "y" : m.optional ? "n" : "miss"} ${c.id === sel.id && st.member === m.name ? "sel" : ""}" style="--c:${color(layerOf(c))}" ${has ? `data-cls="${esc(c.id)}" data-mem="${esc(m.name)}"` : ""} title="${esc(c.name)}.${esc(m.name)}"><i></i></td>`;
    }).join("")}</tr>`);
    const rowL = [...lits].sort((x, y) => x[0].localeCompare(y[0])).map(([where, e]) => `<tr class="${inApp(e.m.file) ? "" : "dim"}"><th class="r" data-at="${esc(e.m.file)}:${e.m.line}" title="${esc(e.m.file)}:${e.m.line}">{ } ${esc(where.replace(/^.*\//, ""))}${e.n > 1 ? ` <small>×${e.n}</small>` : ""}</th>${cols.map((m) =>
      `<td class="${e.keys.has(m.name) ? "y" : "n"}" style="--c:${color(layerOfFile.get(e.m.file) ?? "app")}" ${e.keys.has(m.name) ? `data-at="${esc(e.m.file)}:${e.m.line}"` : ""}><i></i></td>`).join("")}</tr>`);
    const sep = (s: string) => `<tr class="sep"><th colspan="${cols.length + 1}">${s}</th></tr>`;
    return `<table class="cb-m">${head}${rowC.length ? sep(`classes implementing ${esc(p.name)} · ${rowC.length}`) + rowC.join("") : ""}${rowL.length ? sep(`objects written in place, by where · ${rowL.length}`) + rowL.join("") : ""}</table>`;
  }
  function liveRel() {
    const c = live!.classes.find((x) => x.name === st.liveCls);
    if (!c) return `<h4 class="cb-live">▶ ${esc(live!.title)}</h4><p>${live!.classes.length} classes with ${live!.classes.reduce((s, x) => s + x.count, 0)} live instances, captured ${esc(live!.captured.slice(0, 16).replace("T", " "))} from <code>${esc(live!.url)}</code>.</p><p>Yellow rows are classes that exist in the running program but not in the source model: made at run time, or from code outside the model.</p>`;
    const known = knownClass(c.name);
    const refs = c.refs.map((r) => `<a data-live="${esc(r.to)}" title="via ${esc(r.key)}">${esc(r.to)} ×${r.n}</a>`), by = c.heldBy.map((r) => `<a data-live="${esc(r.from)}" title="via ${esc(r.key)}">${esc(r.from)} ×${r.n}</a>`);
    return `<h4 class="cb-live">▶ ${esc(c.name)}<small>${c.count} alive${c.location ? ` · defined at ${esc(c.location)}` : ""}</small></h4>` +
      (known ? `<div class="cb-chips">source ${a(`data-cls="${esc(known.id)}"`, known.name)}</div>` : `<div class="cb-chips">no declaration with this name in the source model</div>`) +
      (refs.length ? `<div class="cb-chips">instances point at ${refs.join("")}</div>` : "") + (by.length ? `<div class="cb-chips">held by ${by.join("")}</div>` : "") +
      (c.overridden.length ? `<div class="cb-chips">replaced on an instance ${c.overridden.map((n) => `<a>${esc(n)}</a>`).join("")}</div>` : "");
  }

  // ── beside the code: what the selection is, its implementors and its senders ──
  function describe() {
    const t = st.type ? byId.get(st.type) : null;
    if (!t || st.layer === "live") return;
    const m = st.member ? t.members.find((x) => x.name === st.member) : null;
    const list = (title: string, items: string[]) => items.length ? `<h4>${title} <span class="n">${items.length}</span></h4><div class="links">${items.join(" ")}</div>` : "";
    const at = (file: string, line: number, text: string) => `<a data-at="${esc(file)}:${line}" title="${esc(file)}:${line}">${esc(text)}</a>`;
    if (!m) {
      const lit = [...new Map((literals.get(t.id) ?? []).map((x) => [x.in, x])).values()];
      ctx.info(`<h3>${esc(t.name)}</h3><p><code>${esc(t.file)}:${t.line}</code></p><p>${esc(t.role)}${t.dynamic ? " made at run time" : ""}${t.exported ? "" : " · not exported"} · ${t.members.length} members</p><p>${esc(t.doc)}</p>` +
        list("Is a", [...t.extends, ...t.implements].map(tlink)) + list("Implemented by classes", (subs.get(t.id) ?? []).map((s) => tlink(s.id))) +
        list("Written in place at", lit.map((x) => at(x.file, x.line, short(x.in).replace(/^.*\//, "")))) +
        list("Holds", t.has.map((h) => tlink(h.type))) + list("Created at", (makersOf.get(t.id) ?? []).filter((x) => x.how === "new").map((x) => at(x.file, x.line, `${x.file.replace(/^.*\//, "")}:${x.line}`))));
      ctx.showCode(t.file, t.line);
      return;
    }
    const root = m.from ?? t.id;
    const impls = cm!.types.filter((x) => x.id !== t.id && x.members.some((y) => y.name === m.name && y.from === root));
    const lits = (literals.get(root) ?? []).filter((x) => x.keys?.includes(m.name));
    const direct = refsTo.get(`${t.id}.${m.name}`) ?? [], via = m.from ? refsTo.get(`${m.from}.${m.name}`) ?? [] : [];
    const sender = (r: ClassModel["refs"][number]) => at(r.file, r.line, `${short(r.in).replace(/^.*\//, "")}:${r.line}`);
    ctx.info(`<h3>${esc(t.name)}.${esc(m.name)}</h3><p><code>${esc(m.sig)}</code></p><p>${esc(m.kind)} · ${esc(m.vis)}${m.optional ? " · optional" : ""}${m.static ? " · static" : ""}</p><p>${esc(m.doc)}</p>` +
      (m.from ? `<h4>Answers</h4><p><a data-cls="${esc(m.from)}" data-mem="${esc(m.name)}">${esc(short(m.from))}.${esc(m.name)}</a></p>` : "") +
      list("Other implementors", [...impls.map((x) => `<a data-cls="${esc(x.id)}" data-mem="${esc(m.name)}">${esc(x.name)}</a>`), ...lits.map((x) => at(x.file, x.line, `{ } ${short(x.in).replace(/^.*\//, "")}`))]) +
      list("Senders", direct.map(sender)) + (m.from ? list(`Senders through ${esc(short(m.from))}`, via.map(sender)) : ""));
    ctx.showCode(t.file, m.line);
  }

  function draw() { drawCats(); drawTypes(); drawGroups(); drawMembers(); drawRel(); }
  function select(type: string | null, member: string | null = null) {
    const t = type ? byId.get(type) : null;
    if (t && st.layer === "live") st.layer = "";
    if (t && !shown(t)) { if (t.role === "record") st.records = true; if (st.layer && layerOf(t) !== st.layer) st.layer = layerOf(t); }
    if (st.type !== type) { st.group = "all"; st.proto = null; }
    st.type = t ? t.id : null; st.member = member;
    draw(); describe(); ctx.changed();
    host.querySelector(".cb-row.on[data-type]")?.scrollIntoView({ block: "nearest" });
  }
  const goto = (s: string) => { const i = s.lastIndexOf(":"); ctx.showCode(s.slice(0, i), +s.slice(i + 1)); };
  const onClick = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-layer],[data-type],[data-group],[data-member],[data-cls],[data-at],[data-proto],[data-live],[data-opt]");
    if (!el || !cm) return;
    const d = el.dataset;
    if (d.opt) { (st as unknown as Record<string, boolean>)[d.opt] = (el as HTMLInputElement).checked; draw(); return; }
    if (d.layer !== undefined) { st.layer = d.layer; st.group = d.layer === "live" ? "0" : "all"; draw(); ctx.changed(); }
    else if (d.live) { st.layer = "live"; st.liveCls = d.live; st.group = "0"; draw(); const k = knownClass(d.live); if (k) ctx.showCode(k.file, k.line); }
    else if (d.type) select(d.type);
    else if (d.group) { st.group = d.group; st.member = null; drawGroups(); drawMembers(); }
    else if (d.member) select(st.type, d.member);
    else if (d.proto) { st.proto = d.proto; drawRel(); }
    else if (d.cls) select(d.cls, d.mem ?? null);
    else if (d.at) goto(d.at);
  };
  host.addEventListener("click", onClick);
  document.getElementById("side")?.addEventListener("click", (e) => { if (host.style.display !== "none") onClick(e); });

  return {
    async show() { await load(); draw(); if (st.type) describe(); else ctx.info(`<h3>Class browser</h3><p>Layer, type, member group, member: each column narrows the next. ◇ is a protocol, ■ a class, ▫ a data record. The number beside a type is how many things implement it. The table below shows which implementor answers which member; click a square for that code.</p>`); },
    refresh() { if (cm) draw(); },
    /** Read the model again (it changed under us) and redraw, keeping the selection if it still exists. */
    async reload() { await load(true); if (st.type && !byId.has(st.type)) { st.type = null; st.member = null; } draw(); if (st.type) describe(); },
    select,
    find(q: string) { const s = q.toLowerCase(); const t = cm?.types.find((x) => x.name.toLowerCase() === s) ?? cm?.types.find((x) => x.name.toLowerCase().startsWith(s)); if (t) select(t.id); return !!t; },
    state: () => ({ ...st, types: cm?.types.length ?? 0, rows: host.querySelectorAll("[data-type]").length, matrixRows: host.querySelectorAll("table.cb-m th.r").length, filled: host.querySelectorAll("table.cb-m td.y").length, live: live?.classes.length ?? 0 }),
  };
}
