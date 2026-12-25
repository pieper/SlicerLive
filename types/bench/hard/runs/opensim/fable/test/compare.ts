// compare.ts <out.json> <ref.json> [model.osim]: errors of run.ts pose against the OpenSim reference
import { parseOsim } from "../opensim.ts";
const out = JSON.parse(Deno.readTextFileSync(Deno.args[0])).poses, ref = JSON.parse(Deno.readTextFileSync(Deno.args[1])).poses;
const wrapping = new Set<string>();
if (Deno.args[2]) for (const m of parseOsim(Deno.readTextFileSync(Deno.args[2])).muscles) if (m.wraps.length) wrapping.add(m.name);
let maxP = 0, maxR = 0, maxM = 0, nb = 0, okb = 0, nm = 0, okm = 0;
const mus = { w: { n: 0, ok01: 0, ok1: 0, max: 0 }, nw: { n: 0, ok01: 0, ok1: 0, max: 0 } };
const worst: Record<string, number> = {};
for (let k = 0; k < ref.length; k++) {
  const o = out[k], r = ref[k];
  for (const b in r.bodies) {
    const dp = Math.hypot(...r.bodies[b].p.map((v: number, i: number) => v - o.bodies[b].p[i]));
    const A = r.bodies[b].R, B = o.bodies[b].R;
    let tr = 0; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) tr += A[i][j] * B[i][j];
    let fro = 0; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) fro += (A[i][j] - B[i][j]) ** 2;
    const ang = 2 * Math.asin(Math.min(1, Math.sqrt(fro) / (2 * Math.SQRT2)));
    maxP = Math.max(maxP, dp); maxR = Math.max(maxR, ang); nb++; if (dp < 1e-4 && ang < 1e-4) okb++;
  }
  for (const m in r.markers) { const d = Math.hypot(...r.markers[m].map((v: number, i: number) => v - o.markers[m][i])); maxM = Math.max(maxM, d); nm++; if (d < 1e-4) okm++; }
  for (const m in r.muscles) {
    const d = Math.abs(r.muscles[m] - o.muscles[m]), s = wrapping.has(m) ? mus.w : mus.nw;
    s.n++; if (d < 1e-4) s.ok01++; if (d < 1e-3) s.ok1++; s.max = Math.max(s.max, d);
    if (d >= 1e-4) worst[m] = Math.max(worst[m] ?? 0, d);
  }
}
console.log(`bodies ${okb}/${nb} maxP ${maxP.toExponential(2)} m maxR ${maxR.toExponential(2)} rad | markers ${okm}/${nm} max ${maxM.toExponential(2)}`);
for (const [k, s] of Object.entries(mus)) console.log(`muscles ${k}: n ${s.n} <0.1mm ${s.ok01} <1mm ${s.ok1} max ${s.max.toExponential(2)}`);
console.log(Object.entries(worst).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${k}:${(v * 1000).toFixed(2)}mm`).join(" "));
