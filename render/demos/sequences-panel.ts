// "Sequences" panel: Slicer's Sequences module toolbar for a LiveScene — pick a browser, scrub, step,
// play, set the rate and looping, and see which sequences it drives and through which proxy nodes.
//
// The panel is a Control in the architecture's sense: it reads `sequenceBrowser` / `sequence` nodes
// from the scene and writes single ops on the browser node. Everything that follows — proxy nodes
// changing, views redrawing, a connected 3D Slicer following — is done by logic/sequences.ts and
// the ordinary scene machinery, not here. With a ModuleServer connected the same controls drive
// Slicer's own sequence browser, and scrubbing or playing in Slicer moves this panel.
//
// "Add example sequence" builds a small 4D scene with no data files: three fiducials on a ring
// that turns one revolution over 24 time points, and a transform sequence sampled at every
// fourth of them (so the transform proxy shows the missing-item rule: it holds its previous item).
// Plain DOM, theme.css. RAS.
import type { AppShell } from "./app-shell.ts";
import type { LiveScene } from "../livescene.ts";
import type { MrsonNode } from "../mrson.ts";
import { BROWSER_DEFAULTS, type SequenceBrowserNode, type SequenceNode, SequencesLogic } from "../../logic/sequences.ts";

export interface SequenceBrowserInfo {
  id: string; name: string; items: number; selected: number; indexValue: string | null; indexName: string; indexUnit: string;
  playing: boolean; driving: boolean; fps: number; looped: boolean;
  sequences: { sequence: string; name: string; items: number; proxy: string | null; proxyName: string | null }[];
}

const FRAMES = 24;
const RADIUS = 40;   // mm

/** The example: nodes for a fiducial sequence, a sparser transform sequence, their proxies and a browser. */
export function exampleSequenceNodes(prefix: string): MrsonNode[] {
  const ring = (k: number) => [0, 1, 2].map((j) => {
    const a = (2 * Math.PI * k) / FRAMES + (2 * Math.PI * j) / 3;
    return { label: `P${j + 1}`, position: [RADIUS * Math.cos(a), RADIUS * Math.sin(a), 10 * j], selected: true };
  });
  const time = (k: number) => String(k * 50);   // ms
  const points: MrsonNode = {
    type: "sequence", id: `${prefix}points`, name: "Ring points", indexName: "time", indexUnit: "ms", indexType: "numeric",
    items: Array.from({ length: FRAMES }, (_, k) => ({ index: time(k), node: { type: "markup", markupType: "fiducial", controlPoints: ring(k), locked: false } })),
  };
  const lift: MrsonNode = {
    type: "sequence", id: `${prefix}lift`, name: "Lift", indexName: "time", indexUnit: "ms", indexType: "numeric",
    items: Array.from({ length: FRAMES / 4 }, (_, q) => ({ index: time(q * 4), node: { type: "transform", transformType: "linear", toParent: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 5 * q, 0, 0, 0, 1] } })),
  };
  const pointsProxy: MrsonNode = { type: "markup", id: `${prefix}pointsProxy`, name: "Ring points", markupType: "fiducial", controlPoints: ring(0), locked: false, visible: true, refs: {} };
  const liftProxy: MrsonNode = { type: "transform", id: `${prefix}liftProxy`, name: "Lift", transformType: "linear", toParent: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], refs: {} };
  const browser: MrsonNode = {
    type: "sequenceBrowser", id: `${prefix}browser`, name: "Example browser", selectedItemNumber: 0, playbackRateFps: 12, playbackLooped: true,
    sequences: [{ sequence: points.id, proxy: pointsProxy.id }, { sequence: lift.id, proxy: liftProxy.id }],
  };
  return [points, lift, pointsProxy, liftProxy, browser];   // the browser last: what it refers to exists first
}

export function registerSequencesPanel(shell: AppShell, opts: { live: LiveScene; onStatus?: (s: string) => void }): SequencesLogic {
  const { live } = opts;
  const logic = new SequencesLogic(live);
  const status = (s: string) => { opts.onStatus?.(s); shell.setStatus(s); };
  let root: HTMLElement | null = null;
  let current = "";        // the browser the panel shows
  let structure = "";      // what the DOM was built for; values are updated in place between rebuilds
  let examples = 0;

  const info = (b: SequenceBrowserNode): SequenceBrowserInfo => {
    const master = logic.masterSequence(b.id);
    const selected = b.selectedItemNumber ?? -1;
    return {
      id: b.id, name: b.name ?? b.id, items: logic.numberOfItems(b.id), selected,
      indexValue: master?.items?.[selected]?.index ?? null,
      indexName: master?.indexName ?? "time", indexUnit: master?.indexUnit ?? "s",
      playing: !!b.playbackActive, driving: logic.isDriving(b.id),
      fps: b.playbackRateFps ?? BROWSER_DEFAULTS.playbackRateFps, looped: b.playbackLooped ?? BROWSER_DEFAULTS.playbackLooped,
      sequences: (b.sequences ?? []).map((s) => {
        const seq = live.nodes.get(s.sequence) as SequenceNode | undefined;
        const proxy = s.proxy ? live.nodes.get(s.proxy) : undefined;
        return { sequence: s.sequence, name: seq?.name ?? s.sequence, items: seq?.items?.length ?? 0, proxy: s.proxy ?? null, proxyName: proxy?.name ?? null };
      }),
    };
  };
  const list = (): SequenceBrowserInfo[] => logic.browsers().map(info);

  function addExample(): string {
    const nodes = exampleSequenceNodes(`example${++examples}:`);
    for (const node of nodes) live.write({ op: "put", id: node.id, node });
    current = nodes[nodes.length - 1].id;
    status("example sequence added: 24 time points");
    render();
    return current;
  }

  function build(all: SequenceBrowserInfo[], b: SequenceBrowserInfo | undefined) {
    root!.innerHTML = `
      <h2>Sequences</h2>
      <div class="sl-row"><button class="sl-primary sl-seq-example">Add example sequence</button></div>
      ${b ? `
      <div class="sl-row"><label>Browser</label><select class="sl-seq-browser">${all.map((x) => `<option value="${x.id}"${x.id === b.id ? " selected" : ""}>${x.name}</option>`).join("")}</select></div>
      <div class="sl-row"><input class="sl-seq-slider" type="range" min="0" max="${Math.max(0, b.items - 1)}" step="1" value="${Math.max(0, b.selected)}" style="flex:1"></div>
      <div class="sl-row"><span class="sl-seq-index"></span></div>
      <div class="sl-row">
        <button class="sl-seq-first" title="First item">⏮</button><button class="sl-seq-prev" title="Previous item">◀</button>
        <button class="sl-primary sl-seq-play" title="Play / pause"></button>
        <button class="sl-seq-next" title="Next item">▶</button><button class="sl-seq-last" title="Last item">⏭</button>
      </div>
      <div class="sl-row"><label>Rate (fps)</label><input class="sl-seq-fps" type="number" min="0.1" max="60" step="0.5" value="${b.fps}"></div>
      <div class="sl-row"><label>Loop</label><input class="sl-seq-loop" type="checkbox"${b.looped ? " checked" : ""}></div>
      <h3>Synchronized sequences</h3>
      ${b.sequences.map((s, i) => `<p class="sl-hint">${i === 0 ? "master · " : ""}<b>${s.name}</b> (${s.items} items) → ${s.proxyName ?? "<i>no proxy yet</i>"}</p>`).join("")}`
      : `<p class="sl-hint">No sequence browser in the scene. Add the example, or connect a 3D Slicer that has a sequence loaded.</p>`}`;
    const $ = <T extends HTMLElement>(s: string) => root!.querySelector(s) as T | null;
    $(".sl-seq-example")!.addEventListener("click", () => addExample());
    if (!b) return;
    const id = b.id;
    $<HTMLSelectElement>(".sl-seq-browser")!.addEventListener("change", (e) => { current = (e.target as HTMLSelectElement).value; render(); });
    $<HTMLInputElement>(".sl-seq-slider")!.addEventListener("input", (e) => logic.setSelectedItemNumber(id, Number((e.target as HTMLInputElement).value)));
    $(".sl-seq-first")!.addEventListener("click", () => logic.selectFirstItem(id));
    $(".sl-seq-last")!.addEventListener("click", () => logic.selectLastItem(id));
    $(".sl-seq-prev")!.addEventListener("click", () => logic.selectNextItem(id, -1));
    $(".sl-seq-next")!.addEventListener("click", () => logic.selectNextItem(id, 1));
    $(".sl-seq-play")!.addEventListener("click", () => logic.setPlaybackActive(id, !logic.browser(id)?.playbackActive));
    $<HTMLInputElement>(".sl-seq-fps")!.addEventListener("change", (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      if (v > 0) live.write({ op: "patch", id, path: "#/playbackRateFps", value: v });
    });
    $<HTMLInputElement>(".sl-seq-loop")!.addEventListener("change", (e) => live.write({ op: "patch", id, path: "#/playbackLooped", value: (e.target as HTMLInputElement).checked }));
  }

  function render() {
    if (!root) return;
    const all = list();
    if (!all.some((x) => x.id === current)) current = all[0]?.id ?? "";
    const b = all.find((x) => x.id === current);
    // Rebuild the DOM only when what is listed changes; a scrub or a playing browser updates values in
    // place, so the slider under the pointer is never replaced.
    const key = JSON.stringify([all.map((x) => [x.id, x.name]), b && [b.id, b.items, b.sequences]]);
    if (key !== structure) { structure = key; build(all, b); }
    if (!b) return;
    const $ = <T extends HTMLElement>(s: string) => root!.querySelector(s) as T;
    const slider = $<HTMLInputElement>(".sl-seq-slider");
    if (Number(slider.value) !== b.selected && b.selected >= 0) slider.value = String(b.selected);
    $(".sl-seq-index").textContent = b.selected < 0 ? "nothing selected"
      : `${b.indexName} = ${b.indexValue} ${b.indexUnit}  ·  item ${b.selected + 1} of ${b.items}` + (b.playing ? (b.driving ? "  ·  playing" : "  ·  playing (peer)") : "");
    $(".sl-seq-play").textContent = b.playing ? "⏸" : "⏵";
    const fps = $<HTMLInputElement>(".sl-seq-fps");
    if (document.activeElement !== fps && Number(fps.value) !== b.fps) fps.value = String(b.fps);
    $<HTMLInputElement>(".sl-seq-loop").checked = b.looped;
  }

  shell.registerPanel({ id: "sequences", title: "Sequences", order: 8, mount(el) { root = el; structure = ""; render(); } });
  live.subscribe((c) => { if (c.kind !== "upsert" || c.type === "sequenceBrowser" || c.type === "sequence") render(); });

  // playback: the logic decides which browsers this place drives; the frame loop only supplies the clock
  const frame = () => { logic.tick(performance.now() / 1000); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);

  Object.assign(globalThis, {
    __sequencesLogic: logic,
    __sequenceBrowsers: list,
    __addExampleSequence: addExample,
    __selectSequenceItem: (id: string, item: number) => logic.setSelectedItemNumber(id, item),
    __playSequence: (id: string, on: boolean) => logic.setPlaybackActive(id, on),
  });
  return logic;
}
