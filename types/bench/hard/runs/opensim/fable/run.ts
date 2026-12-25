// run.ts <verb> <in.json> <out.json> -- native TypeScript OpenSim kinematics (no Python, no OpenSim).
//   pose: { model, poses: [{coord: value}] } -> { poses: [{ bodies, markers, muscles }] }
import { parseOsim, poseOutput } from "./opensim.ts";

const [verb, inPath, outPath] = Deno.args;
if (!verb || !inPath || !outPath) { console.error("usage: run.ts pose <in.json> <out.json>"); Deno.exit(2); }
const input = JSON.parse(Deno.readTextFileSync(inPath));
if (verb === "pose") {
  const t0 = performance.now();
  const model = parseOsim(Deno.readTextFileSync(input.model));
  const t1 = performance.now();
  const respectLocks = input.respectLocks !== false;
  const poses = (input.poses ?? []).map((p: Record<string, number>) => poseOutput(model, p ?? {}, { respectLocks }));
  Deno.writeTextFileSync(outPath, JSON.stringify({ poses }));
  console.log(`${model.name}: ${model.bodies.length} bodies, ${model.coordinates.length} coordinates, ${model.muscles.length} muscles, ${model.markers.length} markers; parsed in ${(t1 - t0).toFixed(0)} ms, ${poses.length} poses in ${(performance.now() - t1).toFixed(0)} ms`);
} else {
  console.error(`unknown verb '${verb}'`);
  Deno.exit(2);
}
