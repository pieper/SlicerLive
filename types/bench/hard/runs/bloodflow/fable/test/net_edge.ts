// Edge cases of the Windkessel solver: Rp = 0 and C = 0 must be the limits of small Rp and small C.
import { pulsatile, scenarios } from "../net.ts";
const tree = { nodes: [[0, 0, 0], [0, 0, 50], [20, 0, 80], [-20, 0, 80]], segments: [{ a: 0, b: 1, radius: 4, length: 50 }, { a: 1, b: 2, radius: 2.5, length: 40 }, { a: 3, b: 1, radius: 2, length: 40 }], inlet: 0, outlets: [2, 3] };
const inflow = Array.from({ length: 32 }, (_, i) => 5000 + 60000 * Math.max(0, Math.sin(2 * Math.PI * i / 32 * 1.4)) * (i < 12 ? 1 : 0));
const base = { tree, viscosity: 0.0035, period: 0.8, inflow, samples: 64 };
const rms = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0) / a.length) / (Math.max(...b) - Math.min(...b));
const run = (o: { Rp: number; C: number; Rd: number }[]) => pulsatile({ ...base, outlets: o.map((x, i) => ({ node: tree.outlets[i], ...x, pressure: 500 })) });
const a = run([{ Rp: 0, C: 3, Rd: 0.3 }, { Rp: 0.02, C: 2, Rd: 0.5 }]), b = run([{ Rp: 1e-7, C: 3, Rd: 0.3 }, { Rp: 0.02, C: 2, Rd: 0.5 }]);
console.log("Rp=0 vs Rp->0:", rms(a.inletPressure, b.inletPressure), rms(a.outletFlow[0], b.outletFlow[0]));
const c = run([{ Rp: 0.05, C: 0, Rd: 0.3 }, { Rp: 0.02, C: 2, Rd: 0.5 }]), d = run([{ Rp: 0.05, C: 1e-7, Rd: 0.3 }, { Rp: 0.02, C: 2, Rd: 0.5 }]);
console.log("C=0 vs C->0:", rms(c.inletPressure, d.inletPressure), rms(c.outletFlow[1], d.outletFlow[1]));
const e = run([{ Rp: 0, C: 0, Rd: 0 }, { Rp: 0.02, C: 2, Rd: 0.5 }]);
console.log("outlet 0 at fixed pressure: mass balance", e.outletFlow[0].map((q, i) => q + e.outletFlow[1][i] - (inflow[i / 2] ?? NaN)).filter((x) => !Number.isNaN(x)).reduce((m, x) => Math.max(m, Math.abs(x)), 0));
const s = scenarios({ ...base, outlets: [{ node: 2, Rp: 0.02, C: 3, Rd: 0.3, pressure: 500 }, { node: 3, Rp: 0.02, C: 2, Rd: 0.5, pressure: 500 }], scenarios: [{ name: "rest" }, { name: "sten", stenoses: [{ segment: 1, lengthFraction: 0.25, diameterReduction: 0.75 }] }] });
console.log(JSON.stringify(s));
console.log("mean flow sums to mean inflow:", s.scenarios.map((x) => x.meanOutletFlow.reduce((p, q) => p + q, 0) / (inflow.reduce((p, q) => p + q, 0) / inflow.length)));
