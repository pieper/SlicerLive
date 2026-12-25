import { LiveScene } from "/Users/pieper/slicer/SlicerLive/render/livescene.ts";
import { coreRegistry } from "/Users/pieper/slicer/SlicerLive/types/deno.ts";
const reg = coreRegistry();
const r = reg.define(Deno.readTextFileSync(new URL("../unit.ts", import.meta.url).pathname), { unit: "unit" });
console.log(r.ok, JSON.stringify(r.diagnostics));
const live = new LiveScene("http://x/", []); const ops: unknown[] = [];
live.subscribe((c) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
const scene = reg.attach(live);
// deno-lint-ignore no-explicit-any
const m = scene.create(reg.class("MusculoskeletalModel"), { name: "gait" }) as any;
m.setCoordinate("knee_angle_r", -0.5); m.setCoordinate("hip_flexion_r", 0.3);
console.log(m.coordinates, ops.map((o) => JSON.stringify(o)));
// deno-lint-ignore no-explicit-any
const mo = scene.create(reg.class("Motion"), { model: m, times: [0, 1], tracks: { knee_angle_r: [0, 1] } }) as any;
mo.seek(0.5); m.setCoordinates(mo.valuesAt(mo.time)); console.log(m.coordinates, mo.duration);
