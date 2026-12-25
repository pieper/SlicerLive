// Build the demo scene: the benchmark's node classes (Fable's unit.ts, unchanged), two units
// added here (sequences.ts, simulated-model.ts), and nodes filled from real OpenSim output.
// Used by the page and by check.ts, so the browser and Deno build exactly the same scene.
import type { TypeRegistry, TypedScene } from "../../../../registry.ts";
import { type Model, musclePath, parseOsim, poseModel, markerPositions } from "../../runs/opensim/fable/opensim.ts";
import { modelNodeFields } from "../../runs/opensim/fable/scene.ts";

export interface SeqData {
  label: string; note: string; source: string; fps: number; times: number[];
  coordinates: Record<string, number[]>; activations: Record<string, number[]>;
  reference: { bodyNames: string[]; markerNames: string[]; muscleNames: string[]; bodies: number[][][]; markers: number[][][]; muscles: number[][] };
}
export interface Walk { opensim: string; model: string; sequences: Record<string, SeqData> }
export interface Sources { unit: string; sequences: string; simulated: string }
// deno-lint-ignore no-explicit-any
type Any = any;

export function defineUnits(reg: TypeRegistry, src: Sources) {
  const out = [];
  for (const [unit, text] of [["opensim", src.unit], ["sequences", src.sequences], ["simulated-model", src.simulated]] as const) {
    const r = reg.define(text, { unit });
    if (!r.ok) throw new Error(`${unit}: ${r.diagnostics.map((d) => `${d.line}:${d.col} ${d.message}`).join("; ")}`);
    out.push(r);
  }
  return out;
}

export function buildScene(reg: TypeRegistry, scene: TypedScene, osim: string, walk: Walk) {
  const model = parseOsim(osim);
  const node: Any = scene.create(reg.class("SimulatedModel"), { ...modelNodeFields(model, walk.model), geometryBase: "Geometry" });
  const browsers: Record<string, Any> = {}, motions: Record<string, Any> = {};
  for (const [key, s] of Object.entries(walk.sequences)) {
    const frame = (tracks: Record<string, number[]>, i: number) => Object.fromEntries(Object.entries(tracks).map(([k, v]) => [k, v[i]]));
    const idx = s.times.map((t) => String(t));
    const q = scene.create(reg.class("Sequence"), { name: `${key} coordinates`, proxyCommand: "setCoordinates", indexValues: idx, values: s.times.map((_, i) => frame(s.coordinates, i)), source: s.source });
    const a = scene.create(reg.class("Sequence"), { name: `${key} activations`, proxyCommand: "setActivations", indexValues: idx, values: s.times.map((_, i) => frame(s.activations, i)), source: s.source });
    browsers[key] = scene.create(reg.class("SequenceBrowser"), { name: s.label, sequences: [q, a], proxies: [node, node], playbackRateFps: s.fps });
    // the benchmark's own form of the same motion
    motions[key] = scene.create(reg.class("Motion"), { name: `${key} motion`, model: node, times: s.times, tracks: s.coordinates, source: s.source });
  }
  return { model, node, browsers, motions };
}

/** The proxy update: hand the browser's current item of each sequence to its proxy node's command. */
export function applyBrowser(browser: Any) {
  const n = browser.selectedItemNumber, seqs = browser.sequences, proxies = browser.proxies;
  for (let i = 0; i < seqs.length; i++) proxies[i][seqs[i].proxyCommand](seqs[i].values[n]);
}

/** Compare the TypeScript engine with what OpenSim computed for every frame. Metres. */
export function validate(model: Model, s: SeqData) {
  let body = 0, marker = 0, muscle = 0;
  const byName = new Map(model.muscles.map((m) => [m.name, m]));
  for (let i = 0; i < s.times.length; i++) {
    const q = Object.fromEntries(Object.entries(s.coordinates).map(([k, v]) => [k, v[i]]));
    const posed = poseModel(model, q), mk = markerPositions(model, posed);
    s.reference.bodyNames.forEach((b, j) => { const p = posed.bodies.get(b)!.p, r = s.reference.bodies[i][j]; body = Math.max(body, Math.hypot(p[0] - r[0], p[1] - r[1], p[2] - r[2])); });
    s.reference.markerNames.forEach((b, j) => { const p = mk[b], r = s.reference.markers[i][j]; marker = Math.max(marker, Math.hypot(p[0] - r[0], p[1] - r[1], p[2] - r[2])); });
    s.reference.muscleNames.forEach((b, j) => { muscle = Math.max(muscle, Math.abs(musclePath(model, posed, byName.get(b)!).length - s.reference.muscles[i][j])); });
  }
  return { frames: s.times.length, bodies: s.reference.bodyNames.length, markers: s.reference.markerNames.length, muscles: s.reference.muscleNames.length, maxBodyErr: body, maxMarkerErr: marker, maxMuscleErr: muscle };
}
