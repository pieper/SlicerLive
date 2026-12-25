// Vessel extraction and blood-flow simulation. Usage: run.ts <verb> <in.json> <out.json>
import { pulsatileCmd, scenarios, steady } from "./net.ts";

const [verb, inPath, outPath] = Deno.args;
if (!verb || !inPath || !outPath) { console.error("usage: run.ts <verb> <in.json> <out.json>"); Deno.exit(2); }
const inp = JSON.parse(Deno.readTextFileSync(inPath));
let out: unknown;
switch (verb) {
  case "steady": out = steady(inp); break;
  case "pulsatile": out = pulsatileCmd(inp); break;
  case "scenarios": out = scenarios(inp); break;
  case "extract": { const m = await import("./extract.ts"); out = m.extract(inp); break; }
  case "tree": { const m = await import("./extract.ts"); out = m.toTree(inp); break; }
  case "flow3d": { const m = await import("./flow3d.ts"); out = await m.flow3d(inp, outPath); break; }
  default: console.error("unknown verb " + verb); Deno.exit(2);
}
Deno.writeTextFileSync(outPath, JSON.stringify(out));
Deno.exit(0);
