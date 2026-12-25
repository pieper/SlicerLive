import { LiveScene } from "../../../../../../../render/livescene.ts";
import { coreRegistry } from "../../../../../../deno.ts";
const reg = coreRegistry(), live = new LiveScene("http://x/", []), ops: unknown[] = [];
live.subscribe((c) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
const scene = reg.attach(live);
const r = reg.define(Deno.readTextFileSync(new URL("../unit.ts", import.meta.url).pathname));
console.log(r.ok);
// deno-lint-ignore no-explicit-any
const b = scene.create(reg.class("SoftBody"), { youngsModulus: 5e4 }) as any;
b.pin([1, 2, 3]); b.pin([3, 4]); b.unpin([1]);
console.log(b.pinned, b.youngsModulus, b.shearModulus, ops.map((o: any) => o.op + ":" + (o.cmd ?? "")));
