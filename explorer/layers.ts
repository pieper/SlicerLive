// The layer vocabulary of the architecture explorer, and the path rules that place every source
// file in one layer. This is the only hand-written part of the model: everything else (modules,
// imports, exports, registries, what each app uses) is extracted from the code by extract.ts.
//
// The layers follow README.md "Layers" and docs/ARCHITECTURE-2026-08-02.md, bottom to top.

export interface Layer {
  id: string;
  name: string;
  /** One line shown on the plate. */
  blurb: string;
  /** r, g, b in 0..1 */
  color: [number, number, number];
}

export const LAYERS: Layer[] = [
  { id: "gpu", name: "GPU substrate", blurb: "device, textures, matrices, budgets", color: [0.42, 0.45, 0.52] },
  { id: "render", name: "Rendering", blurb: "fields composed into one ray-marched shader; slice and 3D renderers", color: [0.25, 0.55, 0.85] },
  { id: "compute", name: "Algorithms and logic", blurb: "GPU kernels, segment effects, readers, measurements: no DOM, no renderer", color: [0.35, 0.72, 0.62] },
  { id: "mrson", name: "mrson", blurb: "the scene as a document: node types and ops", color: [0.80, 0.68, 0.30] },
  { id: "core", name: "LiveScene", blurb: "the model: nodes, write(op), observers, displayable managers", color: [0.90, 0.52, 0.25] },
  { id: "sync", name: "Sync", blurb: "replication, transports, sessions, remote rendering", color: [0.70, 0.45, 0.80] },
  { id: "ui", name: "Interactors and controls", blurb: "pointer interactors and data-bound DOM controls", color: [0.85, 0.42, 0.55] },
  { id: "api", name: "sl API", blurb: "the scripting surface an app page is written against", color: [0.55, 0.80, 0.35] },
  { id: "app", name: "Applications", blurb: "BIR, SEGRoulette, PCCT, LNQ, spine, ReMIND ...", color: [0.92, 0.92, 0.95] },
];
export const LAYER_INDEX: Record<string, number> = Object.fromEntries(LAYERS.map((l, i) => [l.id, i]));

/** What a module is, which sets its glyph. */
export type Kind =
  | "gpu" | "field" | "renderer" | "render" | "kernel" | "logic" | "reader" | "schema" | "model"
  | "manager" | "sync" | "interactor" | "control" | "api" | "app";

// First match wins. Paths are repo-relative with forward slashes.
const RULES: [RegExp, string, Kind][] = [
  // applications first: they live among the library files
  [/^api\/examples\//, "app", "app"],
  [/^render\/demos\/.*-(browser|scene|scenes)\.ts$/, "app", "app"],
  [/^render\/demos\/(slicer-app|build-idc-slim|extract-page|seged-lut)\.ts$/, "app", "app"],
  [/^(examples|desktop)\//, "app", "app"],
  [/^algorithms\/demos\//, "app", "app"],

  [/^api\//, "api", "api"],

  [/^render\/(slice-interactor|vtk-interactor|endoscopy-control)\.ts$/, "ui", "interactor"],
  [/^render\/demos\/(camera-control|slice-control|slice-controller|widget-control|roi-widget|xform-widget|crosshair)\.ts$/, "ui", "interactor"],
  [/^render\/demos\//, "ui", "control"],
  [/^render\/moduleserver\/(live-views|legacy-gui|session-ui)\.ts$/, "ui", "control"],
  [/^render\/(segment-cards|scene-cards|cine-filmstrip)\.ts$/, "ui", "control"],

  [/^render\/(livesync|transport|recorder|recording|av1-presenter|reconstructor|rate-limiter|budget-controller|codec)\.ts$/, "sync", "sync"],
  // a static document delivered into a LiveScene as if it were a peer's snapshot
  [/^render\/scene-document\.ts$/, "sync", "sync"],
  [/^render\/(sessions|moduleserver)\//, "sync", "sync"],
  [/^(server|ModuleServer)\//, "sync", "sync"],

  [/^render\/livescene\.ts$/, "core", "model"],
  [/^logic\/seged-manager\.ts$/, "core", "manager"],
  // a displayable manager that lives in its own file (the others are classes in livescene.ts)
  [/^render\/fiber-manager\.ts$/, "core", "manager"],

  [/^mrson\//, "mrson", "schema"],
  [/^render\/(mrson|liveops|commits)\.ts$/, "mrson", "schema"],
  [/^logic\/(mrcom\/|bulk\.ts)/, "mrson", "schema"],

  [/^algorithms\/(kernels|features)\//, "compute", "kernel"],
  [/^algorithms\//, "compute", "logic"],
  [/^logic\/(readers|writers|idc)\//, "compute", "reader"],
  [/^logic\//, "compute", "logic"],

  [/^render\/(device|textures|mat4|gpu-budget|png|edt-cpu|progress|introspect)\.ts$/, "gpu", "gpu"],
  [/^render\/(fields|.*-field)\.ts$/, "render", "field"],
  [/^render\/(scene-renderer|slice-renderer|slice-scheduler)\.ts$/, "render", "renderer"],
  [/^render\/(zarr|nrrd)\.ts$/, "compute", "reader"],
  [/^render\//, "render", "render"],
];

/** The layer and kind of a repo-relative path, or null when no rule places it. */
export function place(path: string): { layer: string; kind: Kind } | null {
  for (const [re, layer, kind] of RULES) if (re.test(path)) return { layer, kind };
  return null;
}

/** Which generation of the project a file belongs to. v0 is the demos and examples written
 *  before there was a shared API: working code kept as the source of ideas for what comes next.
 *  v1 is built on the sl API. Library code has no generation. */
export function generation(path: string): "v0" | "v1" | null {
  if (/^api\//.test(path)) return "v1";
  if (/^(render\/demos|examples|algorithms\/demos|desktop)\//.test(path) || path.includes(":")) return "v0";
  return null;
}

/** Apps the explorer offers by name. `entry` is repo-relative; "PCCT-Reader:" marks a sibling repo. */
export const APPS: { id: string; name: string; entry: string; note?: string }[] = [
  { id: "segroulette-sl", name: "SEGRoulette (v1, sl)", entry: "api/examples/segroulette.html" },
  { id: "bir-sl", name: "BIR (v1, sl)", entry: "api/examples/bir.html" },
  { id: "segroulette", name: "SEGRoulette (v0)", entry: "render/demos/segroulette-browser.ts" },
  { id: "bir", name: "BIR (v0)", entry: "render/demos/bir-browser.ts" },
  { id: "slicer-app", name: "Slicer app (v0, LiveScene)", entry: "render/demos/slicer-app.ts" },
  { id: "spine", name: "Spine compare (v0)", entry: "examples/spine/spine-compare-browser.ts" },
  { id: "remind", name: "ReMIND compare (v0)", entry: "examples/remind/remind-compare-browser.ts" },
  { id: "pcct", name: "PCCT-Reader (v0)", entry: "PCCT-Reader:src/app.ts", note: "sibling repo" },
];
