// Shared demo "chrome" for ALL SlicerLive demos (DRY): a SlicerLive logo mark (top-right) whose
// hover/click popup holds visualization controls (toggles the demo supplies), and a "?" button
// (top-left) that opens a glass cheat-sheet of the mouse/trackpad/keyboard bindings. Ported from the
// legacy help-overlay.js so the WebGPU demos feel like the old vtk.js ones. Self-contained DOM — no
// render deps; each demo calls installChrome({...}) from its entry.
import { SL_FAVICON, SL_LOGO } from "./sl-logo.ts";

export interface VizControl {
  label: string;
  /** Optional heading emitted above this control. Consecutive controls sharing a section get
   *  one heading between them — how the popup separates "Volume rendering" from organ groups. */
  section?: string;
  disabled?: () => boolean;    // e.g. no segmentation to toggle
  // A control is EITHER a boolean switch (get/set) OR a unified opacity control (getOpacity/setOpacity):
  // the latter clicks through the tri-state (100→50→0) and drags side-to-side into a live opacity slider.
  get?: () => boolean;
  set?: (on: boolean) => void;
  getOpacity?: () => number;
  setOpacity?: (o: number) => void;   // continuous 0..1 (hot-updates while dragging)
  color?: [number, number, number];   // fill tint for the opacity chip (default cyan)
  /** Plain range slider (e.g. Slicer's VR "Shift") — rendered as a label + native <input range>
   *  + live value, on its own row. Distinct from the tri-state opacity chip. */
  /** min/max/step may be functions: a range that is only known once the data has arrived (the
   *  VR shift spans the volume's scalar range, and a streaming load does not have it at build
   *  time) is re-read on every refresh instead of being frozen at zero slices. */
  slider?: {
    min: number | (() => number);
    max: number | (() => number);
    step?: number | (() => number);
    get: () => number;
    set: (v: number) => void;
    format?: (v: number) => string;
  };
  /** A chip of DISCRETE steps, 0..max, with the same feel as the opacity chip: a click advances
   *  one step and wraps to 0 past the top, a sideways drag sets it directly. 0 is a real state
   *  (off), so the control can be clicked or dragged all the way out. For a setting with a few
   *  meaningful values rather than a continuum — e.g. a contour width in pixels. */
  steps?: {
    max: number;
    get: () => number;
    set: (v: number) => void;
    /** Chip label for a value; default is the number. Give 0 a word ("off"), not "0". */
    format?: (v: number) => string;
  };
  /** A value pill that opens a demo-supplied dialog (e.g. the VR-preset thumbnail menu). The row
   *  shows text() on the right; clicking runs run(). */
  button?: { text: () => string; run: () => void };
}
/** A labelled dropdown — e.g. picking which transfer function to apply to a CT. */
export interface SelectControl {
  label: string;
  section?: string;
  options: { value: string; label: string }[];
  get: () => string;
  set: (value: string) => void;
}
export interface SegInfo { num: number; name: string; color: [number, number, number] }
export interface SegmentControls {
  list: () => SegInfo[];              // the current case's segments (re-read each time the popup opens)
  get: (num: number) => number;       // current opacity 0..1
  set: (num: number, o: number) => void;  // set opacity (continuous; hot-updates while dragging)
  /** Set many opacities at once (the filter's "Show only matches" / "Show all") — one rebake
   *  instead of one per segment. Falls back to calling set() per entry. */
  setMany?: (entries: [number, number][]) => void;
  enabled?: () => boolean;           // dim the whole section when there's nothing to toggle
  /** One line under the list, for something true of the segmentation as a whole rather than of
   *  one segment — e.g. that segments overlap and only the topmost is shown. null = nothing. */
  note?: () => string | null;
  /** AP + lateral silhouettes of a segment, as RGBA of `size`x`size`. When present, hovering a row
   *  shows them in a fixed strip under the list — a name like "Vertebra T8" means much less than
   *  seeing the shape, and a strip that does not move keeps the list from reflowing under the
   *  cursor. Null for a segment with no voxels. */
  thumbs?: (num: number) => { ap: Uint8ClampedArray; lat: Uint8ClampedArray; size: number } | null;
}
export interface ChromeOpts {
  controls?: VizControl[];                                   // viz toggles (empty → branding only)
  selects?: SelectControl[];                                 // dropdowns, rendered above the toggles
  segments?: SegmentControls;                                // per-segment visibility list (swatch + toggle)
  help?: { title: string; rows: [string, string][] }[] | false; // override the cheat-sheet; false = no "?" button (host has its own help)
  onChange?: () => void;                                     // after a toggle (redraw)
  anchor?: HTMLElement;                                      // float the badge over this element's top-right corner (e.g. the 3D cell); falls back to the viewport corner when hidden/absent
  about?: { label?: string; url?: string } | false;         // "About" row at the popup bottom (default: About SlicerLive → repo); false to omit
  /** Open the popup as soon as the page loads, so people can see the controls exist at all — DEFAULT
   *  ON, for every demo. It stays up until the pointer enters it and then leaves; a click elsewhere
   *  or a drag on the scene does NOT dismiss it, or someone who goes straight for the 3D view would
   *  never notice it. After that first dismissal the badge behaves exactly as it always has for the
   *  rest of the session. Pass false for a host that needs the view unobstructed on load. */
  openOnLoad?: boolean;
  container?: HTMLElement;                                   // where to append the fixed badge/popup/help (default document.body). Set to a high-z host overlay so the badge isn't painted under it (SlicerRad's viewer).
}
/** refresh() re-reads control state into the popup. destroy() removes all chrome DOM +
 *  listeners — REQUIRED for a host that opens/closes the viewer (e.g. SlicerRad), so the
 *  fixed badge/popup don't leak; single-page demos can ignore it. */
export interface Chrome { refresh(): void; destroy(): void }

const DEFAULT_HELP: { title: string; rows: [string, string][] }[] = [
  { title: "3D view", rows: [
    ["Left-drag", "Rotate"], ["Right-drag", "Zoom"], ["Middle / Shift+Left-drag", "Pan"],
    ["Wheel / two-finger", "Zoom (dolly)"], ["Double-click", "Maximize / restore"],
    ["Shift + move", "Pick → jump slices to the point"],
  ] },
  { title: "Endovascular flight (fly-inside / endo demo)", rows: [
    ["Up / Down", "Move in / out along the view axis"],
    ["Left / Right", "Yaw"], ["Shift + Left/Right", "Pitch"], ["Ctrl + Left/Right", "Roll"],
    ["Space", "Toggle forward cruise"], ["Shift + Space", "Toggle reverse cruise"],
    ["Escape", "Stop"], ["Left-drag", "Look around"], ["Shift + click", "Autopilot target"],
    ["Speed slider", "Travel speed in mm/s (live, applies mid-flight)"],
  ] },
  { title: "Slice views", rows: [
    ["Wheel / Left-drag", "Scroll through slices"], ["Right-drag / ⌘-wheel", "Zoom this slice"],
    ["Middle / Shift+Left-drag", "Pan"], ["Double-click", "Maximize / restore"], ["R", "Reset pan/zoom"],
    ["Shift + move", "Jump the other views to the point under the cursor"],
  ] },
];

function glass(el: HTMLElement, extra = "") {
  el.style.cssText += ";background:linear-gradient(135deg,rgba(58,64,88,.55),rgba(20,24,38,.66));" +
    "backdrop-filter:blur(20px) saturate(1.6);-webkit-backdrop-filter:blur(20px) saturate(1.6);" +
    "border:1px solid rgba(255,255,255,.2);box-shadow:0 18px 50px rgba(0,0,0,.55);" + extra;
}

export function installChrome(opts: ChromeOpts): Chrome {
  const controls = opts.controls ?? [];
  const host = opts.container ?? document.body;
  const help = (opts.help === false ? [] : opts.help) ?? DEFAULT_HELP;

  // Give every SlicerLive demo the SlicerLive favicon (path-independent SVG data URI) unless the
  // page already declares its own icon — so the browser tab shows the mark on all demos.
  try {
    if (typeof document !== "undefined" && document.head && !document.querySelector('link[rel~="icon"]')) {
      const link = document.createElement("link");
      link.rel = "icon";
      link.href = SL_FAVICON; // full data: URI (PNG); browser infers the type
      document.head.appendChild(link);
    }
  } catch { /* non-DOM / locked-down env — ignore */ }

  // ---- "?" help button (top-left) — omitted when help === false (host supplies its own) ----
  let helpBtn: HTMLButtonElement | null = null;
  if (opts.help !== false) {
    helpBtn = document.createElement("button");
    helpBtn.textContent = "?";
    helpBtn.title = "Controls & key bindings";
    helpBtn.style.cssText = "position:fixed;top:12px;left:12px;z-index:74;width:32px;height:32px;padding:0;cursor:pointer;" +
      "display:inline-flex;align-items:center;justify-content:center;border-radius:50%;color:#cfe6ff;" +
      "font:700 15px -apple-system,system-ui,sans-serif;";
    glass(helpBtn);
    helpBtn.onclick = openHelp;
    host.appendChild(helpBtn);
  }

  let helpEl: HTMLElement | null = null;
  function openHelp() {
    if (helpEl) return;
    helpEl = document.createElement("div");
    helpEl.style.cssText = "position:fixed;inset:0;z-index:96;display:flex;align-items:center;justify-content:center;" +
      "background:rgba(6,8,14,.55);font:13px/1.5 -apple-system,system-ui,sans-serif;color:#e8eeff;";
    helpEl.addEventListener("mousedown", (e) => { if (e.target === helpEl) closeHelp(); });
    const panel = document.createElement("div");
    panel.style.cssText = "max-width:min(640px,92vw);max-height:86vh;overflow-y:auto;padding:22px 26px;border-radius:16px;color:#eaf0ff;";
    glass(panel);
    panel.innerHTML = `<div style="font:800 20px -apple-system,system-ui,sans-serif;margin-bottom:4px">SlicerLive — controls</div>`;
    for (const sec of help) {
      const rows = sec.rows.map(([k, d]) =>
        `<div style="font:600 12px ui-monospace,Menlo,monospace;color:#fff5d6;white-space:nowrap">${k}</div>` +
        `<div style="color:rgba(232,238,255,.85)">${d}</div>`).join("");
      panel.innerHTML += `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)">` +
        `<div style="font:700 11px -apple-system,system-ui,sans-serif;letter-spacing:1.1px;text-transform:uppercase;color:#9fe9ff;margin-bottom:9px">${sec.title}</div>` +
        `<div style="display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;align-items:baseline">${rows}</div></div>`;
    }
    panel.innerHTML += `<div style="margin-top:16px;font-size:12px;color:rgba(232,238,255,.55)">Press <b style="color:#fff5d6">esc</b> or click outside to dismiss.</div>`;
    helpEl.appendChild(panel);
    host.appendChild(helpEl);
    document.addEventListener("keydown", escClose, true);
  }
  function escClose(e: KeyboardEvent) { if (e.key === "Escape") closeHelp(); }
  function closeHelp() { if (helpEl) { helpEl.remove(); helpEl = null; document.removeEventListener("keydown", escClose, true); } }

  // ---- SlicerLive logo BADGE (dark rounded mark + "SlicerLive" wordmark), floated over the corner
  // of the 3D view (opts.anchor) like the legacy demo — readable, and the hover target for the popup.
  const logo = document.createElement("div");
  logo.id = "sl-badge";
  logo.title = "SlicerLive — visualization";
  logo.style.cssText = "position:fixed;z-index:74;cursor:pointer;user-select:none;display:flex;flex-direction:column;" +
    "align-items:center;gap:4px;padding:7px 12px 6px;border-radius:14px;background:#121826;" +
    "border:1px solid rgba(255,255,255,.12);box-shadow:0 10px 30px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06);" +
    "transition:transform 120ms ease-out;";
  const mark = document.createElement("img");
  mark.src = SL_LOGO; mark.alt = "SlicerLive";
  mark.style.cssText = "height:40px;width:auto;display:block;filter:drop-shadow(0 0 5px rgba(255,200,80,.5));";
  const word = document.createElement("div");
  word.innerHTML = 'Slicer<b style="color:#ffd34d">Live</b>';
  word.style.cssText = "font:800 12px/1 -apple-system,system-ui,sans-serif;letter-spacing:.5px;color:#eef7ff;" +
    "text-shadow:0 0 14px rgba(255,210,90,.4);";
  logo.appendChild(mark); logo.appendChild(word);
  host.appendChild(logo);

  // Keep the badge pinned to the anchor's (3D cell) top-right corner; fall back to the viewport corner
  // when the anchor is hidden (another view maximized) or absent.
  const place = () => {
    const a = opts.anchor;
    const r = a && a.getClientRects().length ? a.getBoundingClientRect() : null;
    if (r && r.width > 2 && r.height > 2) {
      logo.style.top = Math.round(r.top + 8) + "px";
      logo.style.right = Math.round(globalThis.innerWidth - r.right + 8) + "px";
    } else {
      logo.style.top = "10px"; logo.style.right = "12px";
    }
  };
  place();
  requestAnimationFrame(place);
  globalThis.addEventListener("resize", place);
  const anchorRO = opts.anchor && "ResizeObserver" in globalThis ? new ResizeObserver(place) : null;
  anchorRO?.observe(opts.anchor!);

  const pop = document.createElement("div");
  pop.id = "sl-popup";
  pop.style.cssText = "position:fixed;z-index:73;min-width:210px;max-width:300px;max-height:84vh;overflow-y:auto;padding:10px 12px;border-radius:12px;" +
    "color:#eaf0ff;font:13px -apple-system,system-ui,sans-serif;opacity:0;pointer-events:none;transform:translateY(-6px);" +
    "transition:opacity 120ms ease-out,transform 120ms ease-out;";
  glass(pop);
  host.appendChild(pop);

  // Toggle responsiveness (user report): a change can be heavy (re-bake + scene rebuild), and running
  // it synchronously in the click handler froze even the checkbox until the render finished. Instead:
  // paint the switch optimistically, then run the change AFTER the browser has painted (double-rAF =
  // one frame to show the flipped switch, then do the work) — so the UI is instant and the render
  // enters the adaptive/progressive path (draw3d = kick) instead of blocking.
  const paintSw = (sw: HTMLElement, on: boolean) => {
    sw.style.background = on ? "linear-gradient(180deg,#9fe9ff,#54c6f0)" : "rgba(255,255,255,.18)";
    sw.innerHTML = `<span style="position:absolute;top:2px;left:${on ? 17 : 2}px;width:15px;height:15px;border-radius:50%;background:#fff;transition:left 120ms;box-shadow:0 1px 3px rgba(0,0,0,.4)"></span>`;
  };
  const afterPaint = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

  // Tri-state per-segment opacity box: a rounded chip whose fill width + tint (the segment colour)
  // tracks the level, with a percent label — reads clearly as 100% / 50% / 0% and cycles on click.
  const paintTri = (box: HTMLElement, level: number, color: [number, number, number]) => {
    const pct = Math.round(level * 100);
    const c = `rgb(${Math.round(color[0] * 255)},${Math.round(color[1] * 255)},${Math.round(color[2] * 255)})`;
    box.style.opacity = level < 0.02 ? "0.75" : "1";
    box.innerHTML =
      `<span style="position:absolute;left:0;top:0;bottom:0;width:${pct}%;background:${c};opacity:.9"></span>` +
      `<span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;` +
      `font:700 10px -apple-system,system-ui,sans-serif;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.75)">${pct}%</span>`;
  };

  // Unified opacity control on a chip: a CLICK cycles the tri-state (100 → 50 → 0 → loop); a horizontal
  // DRAG turns it into a continuous opacity slider that hot-updates as you slide (so a volume render can
  // be dialed semi-transparent and composited with the segmentation). Shared by the layer controls and
  // the per-segment list, so every visibility control behaves identically.
  const triNext = (v: number) => (v > 0.66 ? 0.5 : v > 0.04 ? 0 : 1);
  const attachOpacity = (box: HTMLElement, get: () => number, set: (o: number) => void, color: [number, number, number], onChange: () => void) => {
    box.style.cursor = "ew-resize";
    box.title = "Click: 100% → 50% → off · Drag sideways for a live opacity slider";
    const paint = () => paintTri(box, get(), color);
    paint();
    let startX = 0, startV = 0, dragged = false, id = -1;
    box.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      startX = e.clientX; startV = get(); dragged = false; id = e.pointerId;
      try { box.setPointerCapture(id); } catch { /* ignore */ }
    });
    box.addEventListener("pointermove", (e) => {
      if (id < 0) return;
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 3) dragged = true;
      if (dragged) { set(Math.max(0, Math.min(1, startV + dx / 130))); paint(); onChange(); }   // ~130px = full sweep
    });
    const end = () => {
      if (id < 0) return;
      if (!dragged) { set(triNext(get())); paint(); onChange(); }   // no drag → it was a click → tri-state cycle
      try { box.releasePointerCapture(id); } catch { /* ignore */ }
      id = -1;
    };
    box.addEventListener("pointerup", end);
    box.addEventListener("pointercancel", end);
    return paint;
  };
  // Discrete-step chip (VizControl.steps): the opacity chip's gesture vocabulary over whole
  // numbers. The fill tracks v/max so the chip reads at a glance, the label spells the value
  // out, and 0 is a state you can land on rather than a disabled control.
  const attachSteps = (
    box: HTMLElement,
    max: number,
    get: () => number,
    set: (v: number) => void,
    fmt: (v: number) => string,
    color: [number, number, number],
    disabled: () => boolean,
    onChange: () => void,
  ) => {
    box.style.cursor = "ew-resize";
    box.title = `Click to step up (wraps past ${max}) · Drag sideways to set`;
    const c = `rgb(${Math.round(color[0] * 255)},${Math.round(color[1] * 255)},${Math.round(color[2] * 255)})`;
    const paint = () => {
      const v = Math.max(0, Math.min(max, Math.round(get())));
      box.style.opacity = v === 0 ? "0.75" : "1";
      box.innerHTML =
        `<span style="position:absolute;left:0;top:0;bottom:0;width:${(v / max) * 100}%;background:${c};opacity:.9"></span>` +
        `<span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;` +
        `font:700 10px -apple-system,system-ui,sans-serif;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.75)">${fmt(v)}</span>`;
    };
    paint();
    const clamp = (v: number) => Math.max(0, Math.min(max, Math.round(v)));
    let startX = 0, startV = 0, dragged = false, id = -1;
    box.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (disabled()) return;
      startX = e.clientX; startV = get(); dragged = false; id = e.pointerId;
      try { box.setPointerCapture(id); } catch { /* ignore */ }
    });
    box.addEventListener("pointermove", (e) => {
      if (id < 0) return;
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 3) dragged = true;
      if (dragged) {
        const v = clamp(startV + dx / (130 / max));   // ~130px sweeps the whole range, as the opacity chip does
        if (v !== get()) { set(v); onChange(); }
        paint();
      }
    });
    const end = () => {
      if (id < 0) return;
      if (!dragged) { set((clamp(get()) + 1) % (max + 1)); paint(); onChange(); }   // click → step, wrapping to 0
      try { box.releasePointerCapture(id); } catch { /* ignore */ }
      id = -1;
    };
    box.addEventListener("pointerup", end);
    box.addEventListener("pointercancel", end);
    return paint;
  };
  const OPBOX_CSS = "width:44px;height:18px;border-radius:6px;position:relative;overflow:hidden;flex:0 0 auto;" +
    "background:rgba(255,255,255,.14);box-shadow:inset 0 0 0 1px rgba(255,255,255,.18);touch-action:none;";

  const heading = (text: string, first: boolean) => {
    const h = document.createElement("div");
    h.textContent = text;
    h.style.cssText = "font:700 10px -apple-system,system-ui,sans-serif;letter-spacing:1.1px;" +
      "text-transform:uppercase;color:#9fe9ff;margin:" + (first ? "0 0 8px" : "12px 0 6px") + ";" +
      (first ? "" : "border-top:1px solid rgba(255,255,255,.12);padding-top:10px;");
    pop.appendChild(h);
  };

  const selects = opts.selects ?? [];
  const selEls: { c: SelectControl; el: HTMLSelectElement }[] = [];
  let sectionSeen: string | null = null;
  let firstHead = true;
  for (const c of selects) {
    const sec = c.section ?? "Visualization";
    if (sec !== sectionSeen) { heading(sec, firstHead); sectionSeen = sec; firstHead = false; }
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;padding:5px 0;";
    const lab = document.createElement("span"); lab.textContent = c.label;
    const sel = document.createElement("select");
    sel.style.cssText = "flex:1 1 auto;max-width:60%;border-radius:7px;padding:4px 6px;cursor:pointer;" +
      "font:500 12px -apple-system,system-ui,sans-serif;color:#e8eeff;background:rgba(255,255,255,.10);" +
      "border:1px solid rgba(255,255,255,.20);";
    for (const o of c.options) {
      const op = document.createElement("option");
      op.value = o.value; op.textContent = o.label;
      // the popup is glass over the canvas; the native dropdown list needs its own dark bg
      op.style.cssText = "background:#1b2030;color:#e8eeff;";
      sel.appendChild(op);
    }
    sel.value = c.get();
    // stopPropagation: the popup closes on outside clicks, and a <select> click must not count
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = () => { c.set(sel.value); opts.onChange?.(); refresh(); };
    row.appendChild(lab); row.appendChild(sel);
    pop.appendChild(row);
    selEls.push({ c, el: sel });
  }

  const rows: { c: VizControl; row: HTMLElement; sw?: HTMLElement; repaint?: () => void }[] = [];
  if (controls.length) {
    for (const c of controls) {
      const sec = c.section ?? "Visualization";
      if (sec !== sectionSeen) { heading(sec, firstHead); sectionSeen = sec; firstHead = false; }
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:14px;padding:5px 0;";
      if (c.slider) {   // plain range slider (Slicer VR "Shift") — label + value on top, slider below
        row.style.cssText = "display:flex;flex-direction:column;gap:4px;padding:6px 0;";
        const top = document.createElement("div");
        top.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;";
        const lab = document.createElement("span"); lab.textContent = c.label;
        const val = document.createElement("span");
        val.style.cssText = "font:600 11px ui-monospace,Menlo,monospace;color:#9fe9ff;font-variant-numeric:tabular-nums;";
        top.appendChild(lab); top.appendChild(val);
        const inp = document.createElement("input");
        inp.type = "range";
        const num = (v: number | (() => number) | undefined, dflt: number) =>
          v === undefined ? dflt : typeof v === "function" ? v() : v;
        const setBounds = () => {
          inp.min = String(num(c.slider!.min, 0));
          inp.max = String(num(c.slider!.max, 1));
          inp.step = String(num(c.slider!.step, 1));
        };
        setBounds();
        inp.value = String(c.slider.get());
        inp.style.cssText = "width:100%;accent-color:#54c6f0;cursor:pointer;";
        const fmt = c.slider.format ?? ((v: number) => String(Math.round(v)));
        const paint = () => { val.textContent = fmt(c.slider!.get()); };
        inp.oninput = () => { c.slider!.set(parseFloat(inp.value)); paint(); opts.onChange?.(); };
        inp.onpointerdown = (e) => e.stopPropagation();  // don't count as an outside-click
        paint();
        row.appendChild(top); row.appendChild(inp);
        pop.appendChild(row);
        rows.push({ c, row, repaint: () => { setBounds(); inp.value = String(c.slider!.get()); paint(); } });
        continue;
      }
      const lab = document.createElement("span"); lab.textContent = c.label;
      row.appendChild(lab);
      if (c.button) {   // value pill that opens a demo dialog (VR-preset thumbnail menu)
        const pill = document.createElement("span");
        pill.style.cssText = "max-width:60%;border-radius:7px;padding:4px 10px;cursor:pointer;white-space:nowrap;" +
          "overflow:hidden;text-overflow:ellipsis;font:600 12px -apple-system,system-ui,sans-serif;color:#eaf0ff;" +
          "background:rgba(255,255,255,.10);border:1px solid rgba(255,255,255,.20);";
        pill.textContent = c.button.text();
        pill.onclick = (e) => { e.stopPropagation(); c.button!.run(); };
        pill.onpointerdown = (e) => e.stopPropagation();
        row.appendChild(pill);
        pop.appendChild(row);
        rows.push({ c, row, repaint: () => { pill.textContent = c.button!.text(); } });
        continue;
      }
      if (c.steps) {   // discrete-step chip (click steps + wraps, drag sets)
        const box = document.createElement("span");
        box.style.cssText = OPBOX_CSS;
        row.appendChild(box);
        const paint = attachSteps(
          box, c.steps.max, c.steps.get, (v) => c.steps!.set(v),
          c.steps.format ?? ((v) => String(v)), c.color ?? [0.62, 0.9, 1.0],
          () => c.disabled?.() ?? false, () => opts.onChange?.(),
        );
        rows.push({ c, row, repaint: paint });
        pop.appendChild(row);
        continue;
      }
      if (c.getOpacity && c.setOpacity) {   // unified opacity control (tri-state click + drag slider)
        const box = document.createElement("span");
        box.style.cssText = OPBOX_CSS;
        row.appendChild(box);
        const paint = attachOpacity(box, c.getOpacity, (o) => c.setOpacity!(o), c.color ?? [0.62, 0.9, 1.0], () => opts.onChange?.());
        rows.push({ c, row, repaint: paint });
      } else {   // boolean switch
        row.style.cursor = "pointer";
        const sw = document.createElement("span");
        sw.style.cssText = "width:34px;height:19px;border-radius:999px;position:relative;transition:background 120ms;flex:0 0 auto;";
        row.appendChild(sw);
        row.onclick = () => { if (c.disabled?.()) return; const next = !c.get!(); paintSw(sw, next); afterPaint(() => { c.set!(next); opts.onChange?.(); refresh(); }); };
        rows.push({ c, row, sw });
      }
      pop.appendChild(row);
    }
  } else if (opts.about === false && !opts.segments && !selects.length) {
    pop.textContent = "SlicerLive — WebGPU renderer";
  }

  // ---- per-segment opacity (swatch + tri-state box), rebuilt from the current case on each open ----
  const segHost = document.createElement("div");
  pop.appendChild(segHost);
  const segRows: { num: number; name: string; box: HTMLElement; color: [number, number, number]; paint: () => void; row: HTMLElement }[] = [];
  let segPreviewHook: ((num: number | null, name?: string) => void) | undefined;

  // ---- segment filter: a text box over a long list (a TotalSegmentator SEG has ~100 segments) ----
  // Built ONCE and kept outside the rebuilt list, so a rebuild (each popup open, or a SEG that
  // attaches mid-stream) neither loses the typed text nor steals focus from the box.
  // Terms separated by commas match ANY ("kidney, tumor"); each term is a case-insensitive substring.
  const SEG_FILTER_MIN = 7;   // the same length at which the list starts to scroll
  const segFilterBar = document.createElement("div");
  segFilterBar.style.cssText = "margin-top:6px;border-top:1px solid rgba(255,255,255,.12);padding-top:7px;";
  segFilterBar.hidden = true;
  const segFilter = document.createElement("input");
  segFilter.type = "search";
  segFilter.placeholder = "Filter segments (a, b = either)";
  segFilter.spellcheck = false;
  segFilter.autocomplete = "off";
  segFilter.style.cssText = "box-sizing:border-box;width:100%;padding:5px 8px;border-radius:7px;outline:none;" +
    "font:500 12.5px -apple-system,system-ui,sans-serif;color:#eaf0ff;background:rgba(255,255,255,.08);" +
    "border:1px solid rgba(255,255,255,.20);";
  segFilter.onfocus = () => { segFilter.style.borderColor = "#54c6f0"; };
  segFilter.onblur = () => { segFilter.style.borderColor = "rgba(255,255,255,.20)"; };
  const segFilterInfo = document.createElement("div");
  segFilterInfo.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:5px;" +
    "font:500 11px -apple-system,system-ui,sans-serif;color:rgba(234,240,255,.65);";
  const segCount = document.createElement("span");
  const segActions = document.createElement("span");
  segActions.style.cssText = "display:flex;gap:6px;";
  const actionBtn = (text: string, title: string, run: () => void) => {
    const b = document.createElement("span");
    b.textContent = text; b.title = title;
    b.style.cssText = "cursor:pointer;border-radius:6px;padding:2px 7px;white-space:nowrap;color:#9fe9ff;" +
      "background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);";
    b.onpointerdown = (e) => e.stopPropagation();
    b.onclick = (e) => { e.stopPropagation(); run(); };
    return b;
  };
  const segFilterTerms = () =>
    segFilter.value.toLowerCase().split(/[,|]/).map((t) => t.trim()).filter(Boolean);
  const segMatches = (name: string, terms: string[]) =>
    !terms.length || terms.some((t) => name.toLowerCase().includes(t));
  const setSegOpacities = (entries: [number, number][]) => {
    const S = opts.segments;
    if (!S || !entries.length || (S.enabled && !S.enabled())) return;
    if (S.setMany) S.setMany(entries); else for (const [n, o] of entries) S.set(n, o);
    opts.onChange?.();
    paintSegments();
  };
  // "Only matches": the matches at full opacity (or what they already had, if visible), the rest off.
  const showOnly = actionBtn("Show only", "Show only the matching segments; hide the rest", () => {
    const S = opts.segments!; const terms = segFilterTerms();
    setSegOpacities(segRows.map((r) => [r.num, segMatches(r.name, terms) ? (S.get(r.num) > 0 ? S.get(r.num) : 1) : 0]));
  });
  const hideThese = actionBtn("Hide", "Hide the matching segments", () => {
    const terms = segFilterTerms();
    setSegOpacities(segRows.filter((r) => segMatches(r.name, terms)).map((r) => [r.num, 0]));
  });
  const showAll = actionBtn("Show all", "Show every segment at full opacity", () => {
    setSegOpacities(segRows.map((r) => [r.num, 1]));
  });
  segActions.append(showOnly, hideThese, showAll);
  segFilterInfo.append(segCount, segActions);
  segFilterBar.append(segFilter, segFilterInfo);
  segHost.appendChild(segFilterBar);
  const segListHost = document.createElement("div");
  segHost.appendChild(segListHost);
  function applySegFilter() {
    const terms = segFilterTerms();
    let shown = 0;
    for (const r of segRows) {
      const m = segMatches(r.name, terms);
      r.row.style.display = m ? "flex" : "none";   // not .hidden — the row's inline display:flex would win
      if (m) shown++;
    }
    segCount.textContent = terms.length ? `${shown} of ${segRows.length}` : `${segRows.length} segments`;
    showOnly.hidden = hideThese.hidden = !terms.length || !shown;
  }
  segFilter.oninput = applySegFilter;
  // Keys typed here are text, not viewer shortcuts; Escape clears the box first, then leaves it.
  segFilter.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (segFilter.value) { segFilter.value = ""; applySegFilter(); } else segFilter.blur();
    } else if (e.key === "Enter") {
      e.preventDefault();
      showOnly.click();
    }
  };
  segFilter.onpointerdown = (e) => e.stopPropagation();

  function buildSegments() {
    const S = opts.segments;
    segRows.length = 0; segListHost.innerHTML = "";
    segFilterBar.hidden = true;
    if (!S) return;
    const list = S.list();
    const noteText = S.note?.();
    // An empty list can still have something to say — a reader that is WITHHOLDING the
    // segmentation (an irregular series it cannot be registered to) has no rows but owes the
    // viewer the reason.
    if (!list.length && !noteText) return;
    const filtering = list.length >= SEG_FILTER_MIN;
    segFilterBar.hidden = !filtering;
    if (!filtering && segFilter.value) segFilter.value = "";   // a short list shows everything
    const wrap = document.createElement("div");
    wrap.style.cssText = (filtering ? "margin-top:4px;" : "margin-top:6px;border-top:1px solid rgba(255,255,255,.12);") +
      "padding-top:6px;" + (filtering ? "max-height:210px;overflow-y:auto;" : "");
    for (const s of list) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;padding:4px 2px;";
      const left = document.createElement("span");
      left.style.cssText = "display:flex;align-items:center;gap:8px;min-width:0;";
      const swatch = document.createElement("span");
      swatch.style.cssText = `flex:0 0 auto;width:11px;height:11px;border-radius:3px;box-shadow:0 0 0 1px rgba(255,255,255,.25);background:rgb(${Math.round(s.color[0] * 255)},${Math.round(s.color[1] * 255)},${Math.round(s.color[2] * 255)})`;
      const lab = document.createElement("span");
      lab.textContent = s.name;
      lab.style.cssText = "font:500 12.5px -apple-system,system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      left.appendChild(swatch); left.appendChild(lab);
      const box = document.createElement("span");
      box.style.cssText = OPBOX_CSS;
      row.appendChild(left); row.appendChild(box);
      const paint = attachOpacity(box, () => S.get(s.num), (o) => { if (!(S.enabled && !S.enabled())) S.set(s.num, o); }, s.color, () => opts.onChange?.());
      wrap.appendChild(row);
      row.addEventListener("mouseenter", () => segPreviewHook?.(s.num, s.name));
      segRows.push({ num: s.num, name: s.name, box, color: s.color, paint, row });
    }
    // Fixed silhouette strip, filled on row hover. Built once per list so hovering never adds or
    // removes nodes inside the scroller (which would reflow the rows out from under the pointer).
    let preview: HTMLElement | undefined, previewName: HTMLElement | undefined;
    const previewCv: HTMLCanvasElement[] = [];
    if (S.thumbs) {
      preview = document.createElement("div");
      preview.style.cssText = "display:none;margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,.12);";
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:10px;";
      for (const label of ["AP", "LAT"]) {
        const wrap = document.createElement("div");
        wrap.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:2px;";
        const cvs = document.createElement("canvas");
        cvs.width = cvs.height = 64;
        cvs.style.cssText = "width:58px;height:58px;border-radius:6px;background:rgba(255,255,255,.05);box-shadow:inset 0 0 0 1px rgba(255,255,255,.10);";
        const cap = document.createElement("span");
        cap.textContent = label;
        cap.style.cssText = "font:600 9px -apple-system,system-ui,sans-serif;color:rgba(234,246,255,.45);letter-spacing:.06em;";
        wrap.appendChild(cvs); wrap.appendChild(cap);
        row.appendChild(wrap); previewCv.push(cvs);
      }
      previewName = document.createElement("div");
      previewName.style.cssText = "flex:1 1 auto;min-width:0;font:600 12px -apple-system,system-ui,sans-serif;color:#eaf6ff;overflow:hidden;text-overflow:ellipsis;";
      row.appendChild(previewName);
      preview.appendChild(row);
    }
    const showPreview = (num: number | null, name?: string) => {
      if (!preview || !S.thumbs) return;
      const t = num == null ? null : S.thumbs(num);
      if (!t) { preview.style.display = "none"; return; }
      preview.style.display = "block";
      if (previewName) previewName.textContent = name ?? "";
      for (const [i, buf] of [t.ap, t.lat].entries()) {
        const g = previewCv[i].getContext("2d");
        if (!g) continue;
        previewCv[i].width = previewCv[i].height = t.size;
        g.clearRect(0, 0, t.size, t.size);
        g.putImageData(new ImageData(buf.slice(), t.size, t.size), 0, 0);
      }
    };
    segPreviewHook = showPreview;

    if (noteText) {
      const n = document.createElement("div");
      n.textContent = noteText;
      n.style.cssText = "margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(255,196,84,.12);" +
        "color:#ffc454;font:500 11.5px -apple-system,system-ui,sans-serif;line-height:1.35;";
      wrap.appendChild(n);
    }
    wrap.addEventListener("mouseleave", () => segPreviewHook?.(null));
    segListHost.appendChild(wrap);
    if (preview) segListHost.appendChild(preview);
    applySegFilter();
    paintSegments();
  }
  function paintSegments() {
    const S = opts.segments;
    if (!S) return;
    // The segmentation can arrive AFTER the popup exists (a streaming load attaches it part-way
    // through the download), so a repaint has to notice that the list itself changed — the rows
    // and the overlap note are built, not just painted.
    const list = S.list();
    const changed = list.length !== segRows.length ||
      list.some((s, i) => s.num !== segRows[i].num || s.name !== segRows[i].name);
    if (changed) { buildSegments(); return; }
    const dis = S.enabled ? !S.enabled() : false;
    segHost.style.opacity = dis ? "0.4" : "1";
    for (const r of segRows) r.paint();
  }

  // ---- "About SlicerLive" row (matches the legacy popup) ----
  if (opts.about !== false) {
    const about = document.createElement("div");
    const aLabel = opts.about?.label ?? "About SlicerLive";
    const aURL = opts.about?.url ?? "https://github.com/pieper/SlicerLive";
    about.textContent = aLabel;
    about.style.cssText = "cursor:pointer;border-radius:9px;padding:9px 8px 3px;margin-top:4px;" +
      (controls.length || opts.segments ? "border-top:1px solid rgba(255,255,255,.12);" : "") +
      "font:600 13px -apple-system,system-ui,sans-serif;color:#9fe9ff;";
    about.onmouseenter = () => { about.style.background = "rgba(255,255,255,.07)"; };
    about.onmouseleave = () => { about.style.background = "transparent"; };
    about.onclick = (e) => { e.stopPropagation(); globalThis.open(aURL, "_blank", "noopener"); };
    pop.appendChild(about);
  }

  function refresh() {
    for (const { c, el } of selEls) { const v = c.get(); if (el.value !== v) el.value = v; }
    for (const { c, row, sw, repaint } of rows) {
      const dis = c.disabled?.() ?? false;
      row.style.opacity = dis ? "0.4" : "1";
      if (repaint) { repaint(); continue; }     // opacity control repaints its own chip
      const on = c.get!();
      row.style.cursor = dis ? "default" : "pointer";
      sw!.style.background = on ? "linear-gradient(180deg,#9fe9ff,#54c6f0)" : "rgba(255,255,255,.18)";
      sw!.innerHTML = `<span style="position:absolute;top:2px;left:${on ? 17 : 2}px;width:15px;height:15px;border-radius:50%;background:#fff;transition:left 120ms;box-shadow:0 1px 3px rgba(0,0,0,.4)"></span>`;
    }
    paintSegments();
  }
  refresh();

  const show = () => {
    buildSegments();                            // fresh per-case segment list each open
    refresh();
    const b = logo.getBoundingClientRect();     // anchor the popup just below the badge
    pop.style.top = Math.round(b.bottom + 6) + "px";
    pop.style.right = Math.round(globalThis.innerWidth - b.right) + "px";
    pop.style.opacity = "1"; pop.style.pointerEvents = "auto"; pop.style.transform = "translateY(0)";
  };
  const hide = () => { if (document.activeElement === segFilter) segFilter.blur(); pop.style.opacity = "0"; pop.style.pointerEvents = "none"; pop.style.transform = "translateY(-6px)"; };
  let pinned = false;
  // The opening state (openOnLoad): ends the first time the pointer leaves the popup, and until then
  // nothing else closes it.
  let startOpen = false;
  logo.onmouseenter = () => { logo.style.transform = "scale(1.08)"; show(); };
  logo.onclick = () => { startOpen = false; pinned = !pinned; pinned ? show() : hide(); };
  // Typing in the segment filter holds the popup open: the pointer drifting off it mid-word must
  // not snatch the box away (a click outside still closes it).
  const typing = () => document.activeElement === segFilter;
  logo.onmouseleave = () => { logo.style.transform = "scale(1)"; if (!pinned && !startOpen) setTimeout(() => { if (!pop.matches(":hover") && !pinned && !typing()) hide(); }, 120); };
  pop.onmouseleave = () => { startOpen = false; if (!pinned && !typing()) hide(); };
  // A click ANYWHERE outside the badge/popup dismisses it (and unpins). Capture phase + contains()
  // so a control click inside the popup never counts as "outside".
  const onDocDown = (e: Event) => {
    const t = e.target as Node;
    if (logo.contains(t) || pop.contains(t)) return;
    if (startOpen) return;      // the opening state survives a drag on the scene
    pinned = false; hide();
  };
  document.addEventListener("pointerdown", onDocDown, true);

  if (opts.openOnLoad ?? true) {
    startOpen = true;
    // After a frame, so the badge has been laid out and the popup anchors under it.
    requestAnimationFrame(() => { if (startOpen) show(); });
  }

  const destroy = () => {
    document.removeEventListener("pointerdown", onDocDown, true);
    globalThis.removeEventListener("resize", place);
    anchorRO?.disconnect();
    document.removeEventListener("keydown", escClose, true);
    helpBtn?.remove();
    helpEl?.remove();
    logo.remove();
    pop.remove();
  };

  return { refresh, destroy };
}
