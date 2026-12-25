// Build the scene in Deno and print the numbers the page shows.  deno run -A check.ts
import { LiveScene } from "../../../../../render/livescene.ts";
import { coreRegistry } from "../../../../deno.ts";
import { applyBrowser, buildScene, defineUnits, validate, type Walk } from "./scene-build.ts";
const here = new URL(".", import.meta.url).pathname, rd = (p: string) => Deno.readTextFileSync(here + p);
const reg = coreRegistry(), live = new LiveScene("http://x/", []), ops: { op: string; cmd?: string }[] = [];
live.subscribe((c: { op?: { op: string; cmd?: string } }) => { if (c.op) ops.push(c.op); });
const scene = reg.attach(live);
for (const r of defineUnits(reg, { unit: rd("../../runs/opensim/fable/unit.ts"), sequences: rd("sequences.ts"), simulated: rd("simulated-model.ts") })) console.log(r.unit, r.defined.map((d) => d.name).join(", "), `${r.ms.check.toFixed(0)} ms`);
const walk: Walk = JSON.parse(rd("data/walk.json"));
const built = buildScene(reg, scene, rd("data/" + walk.model), walk);
console.log("nodes", [...live.nodes.values()].map((n) => `${n.type}${(n as { subtype?: string }).subtype ? "/" + (n as { subtype?: string }).subtype : ""}`).join(" "));
for (const [k, s] of Object.entries(walk.sequences)) console.log(k, JSON.stringify(validate(built.model, s)));
const b = built.browsers.cmc, n0 = ops.length;
b.setSelectedItemNumber(40); applyBrowser(b);
console.log("item 40: t =", b.selectedIndexValue, "knee_angle_r =", built.node.coordinate("knee_angle_r"), "expected", walk.sequences.cmc.coordinates.knee_angle_r[40], "most active", built.node.mostActive(3));
console.log("ops for one step:", ops.slice(n0).map((o) => `${o.op}${o.cmd ? ":" + o.cmd : ""}`).join(" "));
console.log("issues", scene.check().length);
