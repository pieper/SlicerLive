import * as O from "../osim.ts";
const inp = JSON.parse(Deno.readTextFileSync("in_R2.json")); const ref = JSON.parse(Deno.readTextFileSync("ref_R2.json"));
const m = O.OsimModel.parse(Deno.readTextFileSync(inp.model));
const name = Deno.args[0], i = Number(Deno.args[1]);
const mu = m.muscles.find((x) => x.name === name)!;
const q = m.coordinateValues(inp.poses[i]); const X = m.bodyTransforms(q);
console.log("ref", ref.poses[i].muscles[name], "mine", m.muscleLength(mu, q, X));
const pts = mu.pts.map((p) => O.xpt(X.get(p.body)!, p.loc));
console.log("straight", Math.hypot(...pts[0].map((v, k) => v - pts[1][k])));
for (const w of mu.wraps) {
  const wo = m.wrapObjs.get(w.obj)!; const Xw = O.xmul(X.get(wo.body)!, wo.Xb); const inv = O.xinv(Xw);
  const a = O.xpt(inv, pts[0]), b = O.xpt(inv, pts[1]);
  console.log(w.obj, wo.radius, wo.length, wo.quadrant, a.map((v) => v.toFixed(4)), b.map((v) => v.toFixed(4)), JSON.stringify(O.wrapCylinder(a, b, wo)));
}
