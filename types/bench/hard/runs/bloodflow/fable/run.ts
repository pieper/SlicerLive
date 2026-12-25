// Vessel models from CTA and blood-flow simulation.
//   deno run -A --unstable-webgpu run.ts <verb> <in.json> <out.json>
// verbs: extract | tree | steady | pulsatile | scenarios | flow3d
import { pulsatile, scenarios, steady } from "./net.ts";

const [verb, inPath, outPath] = Deno.args;
if (!verb || !inPath || !outPath) { console.error("usage: run.ts <extract|tree|steady|pulsatile|scenarios|flow3d> <in.json> <out.json>"); Deno.exit(2); }
const inp = JSON.parse(Deno.readTextFileSync(inPath));
const t0 = performance.now();
let out: unknown;
switch (verb) {
  case "steady": { const r = steady(inp); out = { pressure: r.pressure, flow: r.flow, outletFlow: r.outletFlow }; break; }
  case "pulsatile": out = pulsatile(inp); break;
  case "scenarios": out = scenarios(inp); break;
  case "extract": { const m = await import("./extract.ts"); out = m.extract(inp); break; }
  case "tree": { const m = await import("./extract.ts"); out = m.toTree(inp); break; }
  case "flow3d": { const m = await import("./flow3d.ts"); out = await m.flow3d(inp, outPath); break; }
  default: console.error(`unknown verb ${verb}`); Deno.exit(2);
}
Deno.writeTextFileSync(outPath, JSON.stringify(out));
console.log(`${verb}: done in ${((performance.now() - t0) / 1000).toFixed(2)} s -> ${outPath}`);
Deno.exit(0);
