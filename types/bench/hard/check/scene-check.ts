// Scene tier: the unit defines, a node of the class can be made, the command records an op.
//   deno run -A scene-check.ts <unit.ts> <task>
import { LiveScene } from "../../../../render/livescene.ts";
import { coreRegistry } from "../../../deno.ts";
const [path, task] = Deno.args, out: Record<string, unknown> = {};
const CASES: Record<string, { cls: string; also?: string[]; cmd: string; args: unknown[]; field: string }> = {
  opensim: { cls: "MusculoskeletalModel", also: ["Motion"], cmd: "setCoordinate", args: ["knee_angle_r", -0.5], field: "coordinates" },
  softtissue: { cls: "SoftBody", cmd: "pin", args: [[0, 1, 2]], field: "pinned" },
  bloodflow: { cls: "FlowScenario", also: ["VesselTree"], cmd: "addStenosis", args: [0, 0.2, 0.5], field: "" },
};
try {
  const c = CASES[task], reg = coreRegistry(), live = new LiveScene("http://x/", []), ops: any[] = [];
  live.subscribe((ch: any) => { if (ch.op) ops.push(JSON.parse(JSON.stringify(ch.op))); });
  const scene = reg.attach(live);
  const r = reg.define(Deno.readTextFileSync(path), { unit: "unit" });
  out.defined = r.ok; out.diagnostics = r.diagnostics.slice(0, 5).map((d: any) => `${d.line}: ${d.message}`);
  if (r.ok) {
    out.classes = r.defined.map((d: any) => d.name);
    out.has = [c.cls, ...(c.also ?? [])].every((n) => { try { return !!reg.class(n); } catch { return false; } });
    for (const n of c.also ?? []) { try { scene.create(reg.class(n), { name: "x" }); (out.created ??= [] as string[]); (out.created as string[]).push(n); } catch (e) { out[`create_${n}`] = String(e).slice(0, 200); } }
    const node: any = scene.create(reg.class(c.cls), { name: "n" });
    const before = JSON.stringify(live.nodes.get(node.id)), n0 = ops.length;
    node[c.cmd](...c.args);
    const after = JSON.stringify(live.nodes.get(node.id));
    out.cmdOp = ops.slice(n0).some((o) => o.op === "cmd" && o.cmd === c.cmd);
    out.changed = before !== after;
    if (c.field === "coordinates") out.value = (node.coordinates ?? {})["knee_angle_r"] === -0.5;
    if (c.field === "pinned") out.value = JSON.stringify(node.pinned) === "[0,1,2]";
    out.pass = !!(out.has && out.cmdOp && out.changed && (out.value ?? true));
  } else out.pass = false;
} catch (e) { out.error = String(e).slice(0, 300); out.pass = false; }
console.log(JSON.stringify(out));
