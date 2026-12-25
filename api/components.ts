/// <reference lib="dom" />
// Stock controls for the `sl` API. Each one fills an element the page provides with plain DOM
// and keeps it in step with the scene through the same public handles a page script uses
// (sl.volume, sl.segmentation, sl.on). So any of them can be left out and rebuilt by hand: there
// is nothing here a script could not do itself.
//
// Styling is deliberately light and wrapped in :where(), which has no specificity: a page's
// own rule for .sl-segments or .sl-row always wins.
import { createMosaic } from "../render/demos/mosaic.ts";
import { SlError } from "./errors.ts";
import type { Sl } from "./sl.d.ts";

const CSS = `
:where(.sl-ui) { font: 12px system-ui, sans-serif; color: inherit; }
:where(.sl-row) { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
:where(.sl-row > label) { flex: 0 0 5.5em; opacity: .8; }
:where(.sl-row > input[type=range]) { flex: 1 1 auto; min-width: 0; }
:where(.sl-row > select) { flex: 1 1 auto; min-width: 0; }
:where(.sl-swatch) { flex: 0 0 auto; width: 12px; height: 12px; border-radius: 3px; border: 1px solid #0006; cursor: pointer; }
:where(.sl-segment) { cursor: pointer; }
:where(.sl-segment.sl-off) { opacity: .4; }
:where(.sl-segment > span:last-child) { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.sl-presets) { display: flex; flex-wrap: wrap; gap: 4px; }
:where(.sl-readout) { opacity: .7; font-variant-numeric: tabular-nums; }
:where(.sl-progress) { position: relative; }
`;

function host(el: HTMLElement, what: string, cls: string): HTMLElement {
  if (!(el instanceof HTMLElement)) throw new SlError(`${what}(el): el must be an element of the page, e.g. document.getElementById(...).`);
  if (!document.getElementById("sl-ui-style")) {
    const st = document.createElement("style"); st.id = "sl-ui-style"; st.textContent = CSS; document.head.prepend(st);
  }
  el.classList.add("sl-ui", cls);
  return el;
}
// deno-lint-ignore no-explicit-any
function h<T extends HTMLElement = HTMLElement>(tag: string, props: Record<string, any> = {}, ...kids: (Node | string)[]): T {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e as T;
}
const css = (c: [number, number, number]) => `rgb(${c.map((x) => Math.round(x * 255)).join(",")})`;

/** One row per segment: click the swatch to show or hide it, the name to isolate it (again to
 *  show everything). */
export function mountSegmentList(sl: Sl, el: HTMLElement): void {
  host(el, "sl.segmentList", "sl-segments");
  let isolated: number | null = null;
  const render = () => {
    el.replaceChildren(...sl.segmentation.segments.map((s) => {
      const row = h("div", { className: "sl-row sl-segment" + (s.visible ? "" : " sl-off"), title: `${s.name} · ${s.voxels} voxels` });
      const swatch = h("span", { className: "sl-swatch" });
      swatch.style.background = css(s.color);
      swatch.onclick = (e) => { e.stopPropagation(); s.visible = !s.visible; };
      row.onclick = () => {
        if (isolated === s.id) { isolated = null; sl.segmentation.showAll(); }
        else { isolated = s.id; sl.segmentation.isolate(s.id); }
      };
      row.append(swatch, h("span", {}, s.name));
      return row;
    }));
  };
  sl.on("load", () => { isolated = null; render(); });
  sl.on("change", (d) => { if (d.what === "segments") render(); });
  if (sl.loaded) render();
}

/** Preset buttons and a live "W … L …" readout. `presets` picks and orders the buttons. */
export function mountWindowLevel(sl: Sl, el: HTMLElement, opts: { presets?: string[] } = {}): void {
  host(el, "sl.windowLevel", "sl-window-level");
  const names = opts.presets ?? sl.presets.windowLevel;
  const readout = h("div", { className: "sl-readout" });
  const buttons = h("div", { className: "sl-presets" }, ...names.map((n) => {
    const b = h("button", { type: "button" }, n.replace(/^CT /, ""));
    b.onclick = () => sl.volume.applyPreset(n);
    return b;
  }));
  el.replaceChildren(buttons, readout);
  const show = () => { readout.textContent = sl.loaded ? `W ${Math.round(sl.volume.window)}  L ${Math.round(sl.volume.level)}` : ""; };
  sl.on("load", show);
  sl.on("change", (d) => { if (d.what === "windowLevel") show(); });
  show();
}

/** Opacity sliders for the 3D layers and the slice overlay, the rendering preset and crop. */
export function mountLayers(sl: Sl, el: HTMLElement): void {
  host(el, "sl.layers", "sl-layers");
  const slider = (label: string, get: () => number, set: (x: number) => void) => {
    const input = h<HTMLInputElement>("input", { type: "range", min: "0", max: "1", step: "0.01" });
    input.oninput = () => set(+input.value);
    return { row: h("div", { className: "sl-row" }, h("label", {}, label), input), sync: () => { input.value = String(get()); } };
  };
  const check = (label: string, get: () => boolean, set: (on: boolean) => void) => {
    const input = h<HTMLInputElement>("input", { type: "checkbox" });
    input.onchange = () => set(input.checked);
    return { row: h("div", { className: "sl-row" }, h("label", {}, label), input), sync: () => { input.checked = get(); } };
  };
  const r = () => sl.volume.rendering, g = () => sl.segmentation;
  const preset = h<HTMLSelectElement>("select", {}, h("option", { value: "" }, "Grayscale"), ...sl.presets.rendering.map((n) => h("option", { value: n }, n.replace(/^CT-/, ""))));
  preset.onchange = () => { r().preset = preset.value || null; };
  const parts = [
    slider("Volume", () => r().opacity, (x) => { r().opacity = x; }),
    { row: h("div", { className: "sl-row" }, h("label", {}, "Rendering"), preset), sync: () => { preset.value = r().preset ?? ""; } },
    check("Crop", () => r().crop, (on) => { r().crop = on; r().cropBox = on; }),
    slider("Segments", () => g().opacity, (x) => { g().opacity = x; }),
    slider("Slice fill", () => g().fill, (x) => { g().fill = x; }),
    check("Outline", () => g().outline, (on) => { g().outline = on; }),
  ];
  el.replaceChildren(...parts.map((p) => p.row));
  const sync = () => { if (sl.loaded) for (const p of parts) p.sync(); };
  sl.on("load", sync);
  sl.on("change", (d) => { if (d.what === "rendering" || d.what === "segments") sync(); });
  sync();
}

/** The download mosaic: slice thumbnails tile in while a series streams, then it fades out.
 *  Mount it on the element that holds the views so it covers them. */
export function mountProgress(sl: Sl, el: HTMLElement): void {
  host(el, "sl.progress", "sl-progress");
  // A fresh mosaic per load: one that reported a failure cannot be reused.
  let mosaic: ReturnType<typeof createMosaic> | null = null;
  sl.on("progress", (p) => {
    if (p.start) { mosaic?.done(); mosaic = createMosaic(el); }
    if (!mosaic) return;
    if (p.sliceCount) mosaic.setCount(p.sliceCount);
    if (p.thumb) mosaic.thumb(p.thumb.n, p.thumb.w, p.thumb.h, p.thumb.rgba);
    if (p.failed) { mosaic.fail("Could not load", p.msg); return; }
    if (p.msg) mosaic.status(p.msg);
    if (typeof p.frac === "number" && !p.start) mosaic.progress(p.frac);
    if (p.done) { mosaic.done(); mosaic = null; }
  });
}
