import * as O from "../osim.ts";
const inp = JSON.parse(Deno.readTextFileSync("in_R2.json"));
const m = O.OsimModel.parse(Deno.readTextFileSync(inp.model));
const mu = m.muscles.find((x) => x.name === Deno.args[0])!; const i = Number(Deno.args[1]);
const q = m.coordinateValues(inp.poses[i]); const X = m.bodyTransforms(q);
console.log(m.muscleLength(mu, q, X));
for (const p of m.lastPath) console.log(p.map((v) => v.toFixed(5)).join(" "));
