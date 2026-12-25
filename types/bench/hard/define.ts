// Check a unit of node classes against the type registry, the way a running page would.
//   deno run -A types/bench/hard/define.ts path/to/unit.ts
import { coreRegistry } from "../../deno.ts";

const path = Deno.args[0];
if (!path) { console.error("usage: define.ts <unit.ts>"); Deno.exit(2); }
const reg = coreRegistry();
const r = reg.define(Deno.readTextFileSync(path), { unit: "unit" });
for (const d of r.diagnostics) console.log(`${d.line}:${d.col} ${d.message}`);
for (const d of r.defined) console.log(`defined ${d.name} (${d.change})`);
console.log(r.ok ? `ok: checked in ${r.ms.check.toFixed(0)} ms` : "refused");
Deno.exit(r.ok ? 0 : 1);
