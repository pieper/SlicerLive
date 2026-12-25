import { OsimModel } from "../osim.ts";
const inp = JSON.parse(Deno.readTextFileSync("in_R2.json")); const ref = JSON.parse(Deno.readTextFileSync("ref_R2.json"));
const m = OsimModel.parse(Deno.readTextFileSync(inp.model));
const name = Deno.args[0];
const mu = m.muscles.find((x) => x.name === name)!;
const all = mu.wraps.slice();
console.log(JSON.stringify(mu.wraps), mu.pts.map(p=>p.body));
for (let i = 0; i < inp.poses.length; i++) {
  const q = m.coordinateValues(inp.poses[i]); const X = m.bodyTransforms(q);
  const full = m.muscleLength(mu, q, X), r = ref.poses[i].muscles[name];
  if (Math.abs(full - r) < 1e-3) continue;
  const res = [full - r];
  for (const sub of [[], [all[0]], [all[1]], [all[1], all[0]]]) { mu.wraps = sub; res.push(m.muscleLength(mu, q, X) - r); }
  mu.wraps = all;
  console.log(i, res.map((x) => x.toFixed(5)).join(" "));
}
