/// <reference lib="dom" />
// The flat modes of the explorer: the same model as the 3D stack, laid out to use the whole
// screen with text large enough to read.
//
//   layers  the layer cake: one band per layer, top layer first, each a treemap of its folders
//           and blocks. Click a layer's name to give it the whole screen.
//   matrix  who imports whom, folder by folder, ordered by layer (a dependency structure
//           matrix). Anything below the diagonal is a lower layer importing a higher one.
//   apps    every app at once, each as a small copy of the layer cake with its blocks lit
//           (small multiples), so what differs between apps is what you see.
import type { Edge, Model } from "./extract.ts";
import { type Flat, flatLayout } from "./layout.ts";

type RGB = [number, number, number];
export type FlatMode = "layers" | "matrix" | "apps";
export interface FlatCtx {
  model: Model;
  /** Blocks lit by the first and second chosen app, or null when none is chosen. */
  litA(): Set<string> | null; litB(): Set<string> | null;
  litOf(appId: string): Set<string>;
  selected(): string | null;
  select(id: string | null): void;
  solo(): string | null; setSolo(layer: string | null): void;
  /** Edges to draw for the current selection: from, to, colour. */
  edges(): { a: string; b: string; c: RGB }[];
  isUp(e: Edge): boolean;
  /** Put HTML in the side panel. */
  info(html: string): void;
  chooseApp(appId: string): void;
}

const css = (c: RGB, a = 1) => `rgba(${c.map((x) => Math.round(Math.min(1, x) * 255)).join(",")},${a})`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const STYLE = `
.flat { position: absolute; inset: 0; overflow: hidden; }
.flat .band-name { position: absolute; left: 0; padding: 6px 10px; cursor: pointer; overflow: hidden; border-left: 4px solid; }
.flat .band-name b { display: block; font-size: 16px; line-height: 1.15; }
.flat .band-name span { display: block; font-size: 12px; color: #8b95a8; margin-top: 3px; }
.flat .band-name:hover b { text-decoration: underline; }
.flat .grp { position: absolute; border-radius: 4px; }
.flat .grp > i { position: absolute; left: 5px; top: 0; right: 4px; font: 600 11px/16px system-ui; font-style: normal; color: #aeb7c7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.flat .tile { position: absolute; border-radius: 3px; color: #0b0d12; overflow: hidden; cursor: pointer; display: flex; align-items: center; justify-content: center; text-align: center; font-weight: 600; line-height: 1.1; padding: 0 2px; }
.flat .tile.sl { border-radius: 10px; }
.flat .tile.nodeType { border-radius: 0; box-shadow: inset 0 0 0 1.5px #0b0d1299; }
.flat .tile.manager { border-radius: 0 10px 0 10px; }
.flat .tile.v0 { background-image: repeating-linear-gradient(135deg, #0000 0 6px, #0b0d1220 6px 8px); }
.flat .tile.dim { opacity: .16; }
.flat .tile.onlyB { opacity: 1; background: none !important; color: #d8dee9; box-shadow: inset 0 0 0 2px #fff9; }
.flat .tile.both { box-shadow: inset 0 0 0 2px #fff; }
.flat .tile:hover { filter: brightness(1.25); z-index: 2; }
.flat .tile.sel { box-shadow: 0 0 0 3px #fff, 0 0 12px 3px #fff8; z-index: 3; opacity: 1; }
.flat .tile.nb { opacity: 1; box-shadow: 0 0 0 2px #ffffffb0; z-index: 2; }
.flat svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 4; }
.flat .key { position: absolute; left: 8px; right: 8px; bottom: 4px; text-align: right; font-size: 12px; color: #8b95a8; background: #0b0d12cc; padding: 2px 8px; border-radius: 4px; z-index: 5; }
.mx { position: absolute; inset: 0; overflow: auto; padding: 10px 14px; }
.mx table { border-collapse: collapse; }
.mx td { width: var(--c); height: var(--c); min-width: var(--c); padding: 0; text-align: center; font: 600 11px/1 system-ui; color: #fff; border: 1px solid #0b0d12; cursor: default; }
.mx td.c { cursor: pointer; } .mx td.c:hover { outline: 2px solid #fff; }
.mx td.d { background: #1a1f2a; }
.mx th { font: 500 12px/1.1 system-ui; white-space: nowrap; padding: 0 8px 0 0; text-align: right; }
.mx th.col { height: 150px; vertical-align: bottom; padding: 0; text-align: left; }
.mx th.col div { width: var(--c); writing-mode: vertical-rl; transform: rotate(180deg); padding: 6px 0; }
.mx th.lay { text-align: left; padding: 0 10px 0 0; font-weight: 700; font-size: 13px; }
.mx p { margin: 0 0 8px; color: #8b95a8; font-size: 13px; max-width: 70em; }
.multi { position: absolute; inset: 0; display: grid; gap: 10px; padding: 10px; overflow: auto; }
.multi figure { margin: 0; display: grid; grid-template-rows: auto 1fr; min-height: 0; cursor: pointer; border: 1px solid #232836; border-radius: 6px; padding: 6px 8px 8px; }
.multi figure:hover { border-color: #6fb1ff; }
.multi figcaption { font-size: 14px; font-weight: 600; display: flex; justify-content: space-between; gap: 8px; padding-bottom: 4px; }
.multi figcaption span { color: #8b95a8; font-weight: 400; font-size: 12px; }
.multi canvas { width: 100%; height: 100%; min-height: 0; display: block; }
`;

export function mountFlat(host: HTMLElement, ctx: FlatCtx) {
  const { model } = ctx;
  if (!document.getElementById("flat-style")) { const st = document.createElement("style"); st.id = "flat-style"; st.textContent = STYLE; document.head.append(st); }
  const color = new Map(model.layers.map((l) => [l.id, l.color as RGB]));
  const blurb = new Map(model.layers.map((l) => [l.id, l.blurb]));
  const layerIx = new Map(model.layers.map((l, i) => [l.id, i]));
  const modules = new Map(model.modules.map((m) => [m.id, m]));
  let mode: FlatMode = "layers", flat: Flat | null = null;
  const root = document.createElement("div");
  host.append(root);

  // ── layers ──
  const GUT = 190;
  function layers() {
    const w = host.clientWidth, h = host.clientHeight, solo = ctx.solo();
    flat = flatLayout(model, w - 8, h - 34, { solo, gutter: GUT, head: 16, gap: 6 });
    const A = ctx.litA(), B = ctx.litB(), sel = ctx.selected();
    const edges = ctx.edges(), nb = new Set(edges.flatMap((e) => [e.a, e.b]));
    const parts: string[] = [];
    for (const b of flat.bands) {
      const c = color.get(b.layer)!;
      parts.push(`<div class="band-name" data-layer="${b.layer}" title="${solo ? "Back to all layers" : "Look at this layer alone"}" style="top:${b.y + 4}px;width:${GUT - 8}px;height:${b.h}px;border-color:${css(c)}"><b style="color:${css(c)}">${esc(b.name)}</b><span>${b.h > 62 ? esc(blurb.get(b.layer) ?? "") : ""}</span><span>${b.count} blocks${solo ? " · click to go back" : ""}</span></div>`);
    }
    for (const g of flat.groups) {
      parts.push(`<div class="grp" style="left:${g.x + 4}px;top:${g.y + 4}px;width:${g.w}px;height:${g.h}px;background:${css(color.get(g.layer)!, 0.1)}">${g.h > 40 && g.w > 40 ? `<i>${esc(g.name)}</i>` : ""}</div>`);
    }
    for (const t of flat.tiles) {
      const inA = !A || A.has(t.id), inB = !!B && B.has(t.id);
      const cls = ["tile", t.kind];
      if (modules.get(t.id)?.gen === "v0") cls.push("v0");
      if (t.id === sel) cls.push("sel"); else if (nb.has(t.id)) cls.push("nb");
      if (B) cls.push(inA && inB ? "both" : inB ? "onlyB" : inA ? "" : "dim"); else if (!inA) cls.push("dim");
      const fs = Math.max(9, Math.min(15, t.h * 0.42, t.w / Math.max(4, t.label.length) * 1.75));
      const text = t.w > 30 && t.h > 13 ? esc(t.label) : "";
      const c = t.kind === "module" ? color.get(t.layer)! : color.get(t.layer)!.map((x) => x + (1 - x) * 0.35) as RGB;
      parts.push(`<div class="${cls.join(" ")}" data-id="${esc(t.id)}" title="${esc(t.id)}" style="left:${t.x + 5}px;top:${t.y + 5}px;width:${Math.max(1, t.w - 2)}px;height:${Math.max(1, t.h - 2)}px;background:${css(c)};font-size:${fs}px">${text}</div>`);
    }
    const at = new Map(flat.tiles.map((t) => [t.id, t]));
    const paths = edges.map((e) => {
      const a = at.get(e.a), b = at.get(e.b); if (!a || !b) return "";
      const x1 = a.x + a.w / 2 + 4, y1 = a.y + a.h / 2 + 4, x2 = b.x + b.w / 2 + 4, y2 = b.y + b.h / 2 + 4, k = Math.max(30, Math.abs(y2 - y1) * 0.45);
      const d = Math.abs(y2 - y1) < 8 ? `M${x1},${y1} Q${(x1 + x2) / 2},${y1 - 40} ${x2},${y2}` : `M${x1},${y1} C${x1},${y1 + Math.sign(y2 - y1) * k} ${x2},${y2 - Math.sign(y2 - y1) * k} ${x2},${y2}`;
      return `<path d="${d}" fill="none" stroke="${css(e.c, 0.6)}" stroke-width="1.5"/><circle cx="${x2}" cy="${y2}" r="4" fill="${css(e.c)}"/>`;
    }).join("");
    const key = B ? "solid: first app · outline: second app only · white edge: both" : sel ? "blue: imports · orange: imported by · red: points up a layer" : "hatched: v0 demo code · rounded: sl member · square: node type";
    root.className = "flat";
    root.innerHTML = parts.join("") + `<svg>${paths}</svg><div class="key">${key}</div>`;
  }
  root.addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    const tile = el.closest<HTMLElement>("[data-id]"), band = el.closest<HTMLElement>("[data-layer]"), cell = el.closest<HTMLElement>("[data-cell]"), fig = el.closest<HTMLElement>("[data-app]");
    if (tile) ctx.select(tile.dataset.id === ctx.selected() ? null : tile.dataset.id!);
    else if (band) ctx.setSolo(ctx.solo() ? null : band.dataset.layer!);
    else if (cell) cellInfo(cell.dataset.cell!);
    else if (fig) ctx.chooseApp(fig.dataset.app!);
    else if (mode === "layers" && ctx.selected()) ctx.select(null);
  });

  // ── matrix ──
  interface Grp { key: string; layer: string; name: string }
  let grps: Grp[] = [], cells = new Map<string, Edge[]>();
  function matrix() {
    const A = ctx.litA();
    const groupOf = (id: string): string => { const m = modules.get(id)!; const p = id.split("/"); p.pop(); return `${m.layer}|${m.external ? id.split(":")[0] : p.slice(0, 2).join("/") || "."}`; };
    const mods = model.modules.filter((m) => !A || A.has(m.id));
    grps = [...new Set(mods.map((m) => groupOf(m.id)))].map((key) => ({ key, layer: key.split("|")[0], name: key.split("|")[1] }))
      .sort((a, b) => layerIx.get(b.layer)! - layerIx.get(a.layer)! || (a.name < b.name ? -1 : 1));
    cells = new Map();
    for (const e of model.edges) {
      if (A && !(A.has(e.from) && A.has(e.to))) continue;
      const k = `${groupOf(e.from)}>${groupOf(e.to)}`;
      (cells.get(k) ?? cells.set(k, []).get(k)!).push(e);
    }
    const n = grps.length, c = Math.max(18, Math.min(30, Math.floor((Math.min(host.clientWidth - 330, host.clientHeight - 230)) / n)));
    const max = Math.max(1, ...[...cells.values()].map((v) => v.length));
    let html = `<p>Each row imports each column it has a number in. Rows and columns are folders in layer order, top layer first, so imports that respect the layers sit above the diagonal. <b style="color:#ff6b6b">Red</b> cells are a lower layer importing a higher one. Click a cell for the imports behind it.${A ? " Showing only the chosen app." : ""}</p><table style="--c:${c}px"><tr><th></th><th></th>` +
      grps.map((g) => `<th class="col"><div style="color:${css(color.get(g.layer)!)}">${esc(g.name)}</div></th>`).join("") + "</tr>";
    grps.forEach((r, i) => {
      const firstOfLayer = i === 0 || grps[i - 1].layer !== r.layer;
      html += `<tr${firstOfLayer ? ' style="border-top:6px solid #0b0d12"' : ""}><th class="lay" style="color:${css(color.get(r.layer)!)}">${firstOfLayer ? esc(model.layers.find((l) => l.id === r.layer)!.name) : ""}</th><th style="color:${css(color.get(r.layer)!)}">${esc(r.name)}</th>`;
      grps.forEach((col, j) => {
        const es = cells.get(`${r.key}>${col.key}`);
        if (!es) { html += `<td class="${i === j ? "d" : ""}"></td>`; return; }
        const up = layerIx.get(r.layer)! < layerIx.get(col.layer)!, t = 0.25 + 0.75 * Math.log(1 + es.length) / Math.log(1 + max);
        html += `<td class="c" data-cell="${esc(r.key)}>${esc(col.key)}" title="${esc(r.name)} imports ${esc(col.name)}: ${es.length}" style="background:${up ? css([1, 0.25, 0.22], t) : i === j ? css([0.5, 0.55, 0.65], t * 0.7) : css([0.3, 0.6, 1], t)}">${c >= 18 ? es.length : ""}</td>`;
      });
      html += "</tr>";
    });
    root.className = "mx"; root.innerHTML = html + "</table>";
  }
  function cellInfo(key: string) {
    const es = cells.get(key) ?? [], [a, b] = key.split(">").map((k) => k.split("|")[1]);
    ctx.info(`<h3>${esc(a)} imports ${esc(b)}</h3><p>${es.length} import${es.length === 1 ? "" : "s"}</p>` +
      es.map((e) => `<div class="${ctx.isUp(e) ? "bad" : ""}"><a data-sel="${esc(e.from)}">${esc(e.from.split("/").pop()!)}</a>:${e.line} → <a data-sel="${esc(e.to)}">${esc(e.to.split("/").pop()!)}</a></div>`).join(""));
  }

  // ── apps ──
  function apps() {
    const n = model.apps.length, cols = n > 6 ? 4 : n > 2 ? 3 : n;
    root.className = "multi";
    root.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    root.style.gridAutoRows = `minmax(${Math.max(230, Math.floor((host.clientHeight - 30) / Math.ceil(n / cols)))}px, 1fr)`;
    root.innerHTML = model.apps.map((a) => `<figure data-app="${a.id}" title="Open ${esc(a.name)} in the layer view"><figcaption>${esc(a.name)}<span>${a.modules.length} modules${a.sl.length ? ` · ${a.sl.length} sl members` : ""}${a.missing.length ? " · broken import" : ""}</span></figcaption><canvas></canvas></figure>`).join("");
    requestAnimationFrame(() => {
      for (const fig of root.querySelectorAll<HTMLElement>("figure")) {
        const cv = fig.querySelector("canvas")!, dpr = Math.min(2, devicePixelRatio || 1);
        const w = cv.clientWidth, h = cv.clientHeight; cv.width = w * dpr; cv.height = h * dpr;
        const g = cv.getContext("2d")!; g.scale(dpr, dpr);
        const lit = ctx.litOf(fig.dataset.app!), f = flatLayout(model, w, h, { gutter: 0, gap: 3 });
        for (const b of f.bands) { g.fillStyle = css(color.get(b.layer)!, 0.08); g.fillRect(b.x, b.y, b.w, b.h); }
        for (const t of f.tiles) {
          const on = lit.has(t.id);
          g.fillStyle = css(color.get(t.layer)!, on ? 1 : 0.13);
          g.fillRect(t.x + 0.5, t.y + 0.5, Math.max(1, t.w - 1), Math.max(1, t.h - 1));
        }
        g.font = "600 11px system-ui"; g.textBaseline = "top";
        for (const b of f.bands) {
          const count = f.tiles.filter((t) => t.layer === b.layer && lit.has(t.id)).length;
          if (b.h < 13) continue;
          const text = `${b.name}  ${count}`;
          g.fillStyle = "#0b0d12c0"; g.fillRect(b.x, b.y, g.measureText(text).width + 8, 14);
          g.fillStyle = count ? css(color.get(b.layer)!.map((x) => x + (1 - x) * 0.3) as RGB) : "#6b7486"; g.fillText(text, b.x + 4, b.y + 1.5);
        }
      }
    });
  }

  function refresh() {
    root.style.cssText = "";
    if (mode === "layers") layers(); else if (mode === "matrix") matrix(); else apps();
  }
  new ResizeObserver(() => { if (host.style.display !== "none" && host.clientWidth) refresh(); }).observe(host);
  return {
    show(m: FlatMode) { mode = m; refresh(); },
    refresh,
    get mode() { return mode; },
    /** Where a block is on the page, for tests. */
    rectOf: (id: string) => root.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.getBoundingClientRect() ?? null,
    counts: () => ({ tiles: root.querySelectorAll(".tile").length, labelled: [...root.querySelectorAll(".tile")].filter((t) => t.textContent).length, dim: root.querySelectorAll(".tile.dim").length, paths: root.querySelectorAll("svg path").length, cells: root.querySelectorAll("td.c").length, red: [...root.querySelectorAll<HTMLElement>("td.c")].filter((c) => c.style.background.includes("255, 64")).length, figures: root.querySelectorAll("figure").length }),
  };
}
