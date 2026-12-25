import { coreRegistry } from "../../../../../../deno.ts";
import { LiveScene } from "../../../../../../../render/livescene.ts";
const reg = coreRegistry();
const r = reg.define(Deno.readTextFileSync(new URL("../unit.ts", import.meta.url).pathname), { unit: "unit" });
if (!r.ok) throw new Error("refused");
const live = new LiveScene("http://x/", []), ops: unknown[] = [];
live.subscribe((c: { op?: unknown }) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
// deno-lint-ignore no-explicit-any
const scene = reg.attach(live) as any;
const seg = scene.create("Segmentation", { segments: [{ labelValue: 1, name: "liver" }] });
const body = scene.create("SoftBody", { name: "liver", youngsModulus: 4000, segmentation: seg, segment: 1 });
body.pin([5, 2, 9, 2]); body.pin([1]); body.unpin([9]);
console.log("pinned", body.pinned, "isPinned(2)", body.isPinned(2), "G", body.shearModulus.toFixed(1), "seg", body.segmentation?.id);
console.log(ops.map((o) => JSON.stringify(o)).join("\n"));
try { body.setMaterial(1000, 0.6, 1000); } catch (e) { console.log("refused:", (e as Error).message); }
if (JSON.stringify(body.pinned) !== "[1,2,5]") throw new Error("pin failed");
console.log("scene ok");
