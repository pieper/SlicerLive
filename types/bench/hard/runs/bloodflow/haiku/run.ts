// Vessel models and blood-flow CLI.
//   deno run -A --unstable-webgpu run.ts <verb> <in.json> <out.json>
import { flow3dSolve } from "./flow3d.ts";
import { extractCenterlines } from "./extract.ts";
import { readVolume } from "./volume.ts";
import { applyStenoses, pulsatileSolve, scenarioRun, steadySolve, summarise, type Tree, type SteadyOutlet, type WkOutlet } from "./net.ts";

const [verb, inPath, outPath] = Deno.args;

/** Extraction output (branches between junctions, outlet tips) to a tree: nodes are branch end points. */
function buildTree(branches: { points: number[][]; radii: number[] }[], outlets: number[][]) {
  const key = (p: number[]) => p.map((v) => Math.round(v * 1e4)).join(",");
  const nodeOf = new Map<string, number>();
  const nodes: number[][] = [];
  const id = (p: number[]) => {
    const k = key(p);
    let n = nodeOf.get(k);
    if (n === undefined) { n = nodes.length; nodes.push(p.slice()); nodeOf.set(k, n); }
    return n;
  };
  const segments: { a: number; b: number; radius: number; length: number }[] = [];
  for (const b of branches) {
    const pts = b.points;
    let length = 0;
    for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]);
    const radius = b.radii.reduce((x, y) => x + y, 0) / b.radii.length;
    segments.push({ a: id(pts[0]), b: id(pts[pts.length - 1]), radius, length });
  }
  const outletIds = outlets.map((p) => id(p));
  const degree = new Array(nodes.length).fill(0);
  for (const s of segments) { degree[s.a]++; degree[s.b]++; }
  const isOutlet = new Set(outletIds);
  let inlet = -1, best = -1;
  for (let n = 0; n < nodes.length; n++) {
    if (degree[n] !== 1 || isOutlet.has(n)) continue;
    const r = segments.find((s) => s.a === n || s.b === n)!.radius;
    if (r > best) { best = r; inlet = n; }
  }
  return { nodes, segments, inlet, outlets: [...new Set(outletIds)] };
}
const usage = () => { console.error("usage: run.ts <extract|steady|pulsatile|scenarios|flow3d|tree> <in.json> <out.json>"); Deno.exit(2); };
if (!verb || !inPath || !outPath) usage();

const input = JSON.parse(Deno.readTextFileSync(inPath));
let output: unknown;

switch (verb) {
  case "steady": {
    const r = steadySolve(input.tree as Tree, input.viscosity, input.inflow, input.outlets as SteadyOutlet[]);
    output = r;
    break;
  }
  case "pulsatile": {
    const r = pulsatileSolve(input.tree, input.viscosity, input.period, input.inflow, input.outlets as WkOutlet[], input.samples ?? 256);
    output = { t: r.t, inletPressure: r.inletPressure, outletFlow: r.outletFlow };
    break;
  }
  case "scenarios": {
    const scenarios = (input.scenarios ?? []).map((sc: any) => ({ name: sc.name, ...scenarioRun(input, sc) }));
    output = { scenarios };
    break;
  }
  case "extract": {
    output = extractCenterlines(readVolume(input.volume), input.seed);
    break;
  }
  case "tree": {
    output = buildTree(input.branches, input.outlets);
    break;
  }
  case "flow3d": {
    const abs = outPath.startsWith("/") ? outPath : `${Deno.cwd()}/${outPath}`;
    output = await flow3dSolve(input, abs.replace(/\.json$/, "") + ".velocity.f32");
    break;
  }
  default:
    console.error(`verb ${verb} not implemented yet`);
    Deno.exit(2);
}

Deno.writeTextFileSync(outPath, JSON.stringify(output));
console.log(`${verb}: wrote ${outPath}`);
