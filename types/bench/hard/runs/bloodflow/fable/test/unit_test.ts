// deno run -A types/bench/hard/runs/bloodflow/fable/test/unit_test.ts
import { LiveScene } from "../../../../../../../render/livescene.ts";
import { coreRegistry } from "../../../../../../deno.ts";
const reg = coreRegistry(), live = new LiveScene("http://x/", []), ops: unknown[] = [];
live.subscribe((c: { op?: unknown }) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
const scene = reg.attach(live);
const r = reg.define(Deno.readTextFileSync(new URL("../unit.ts", import.meta.url).pathname), { unit: "unit" });
if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
// deno-lint-ignore no-explicit-any
const seg = scene.create(reg.class("Segmentation")) as any;
// deno-lint-ignore no-explicit-any
const t = scene.create(reg.class("VesselTree"), { name: "aorta", segmentation: seg }) as any;
t.addNode([0, 0, 0]); t.addNode([0, 0, 30]); t.addSegment(0, 1, 4);
// deno-lint-ignore no-explicit-any
const s = scene.create(reg.class("FlowScenario"), { name: "stenosis", tree: t, inflowScale: 1.5 }) as any;
s.addStenosis(0, 0.3, 0.6);
s.setResults({ meanInletPressure: 1, systolicInletPressure: 3, diastolicInletPressure: 0.5, meanOutletFlow: [1] });
console.log(t.totalLength, t.resistance(0, 0.0035), s.stenoses, s.tree === t, t.segmentation === seg, s.pulsePressure, s.status);
console.log(JSON.stringify(ops.slice(-2)));
try { s.addStenosis(5, 0.3, 0.6); } catch (e) { console.log("refused:", (e as Error).message); }
console.log("issues", scene.check());
