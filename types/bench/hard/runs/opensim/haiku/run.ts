// OpenSim task entry point.  deno run -A run.ts pose <in.json> <out.json>
import { Musculoskeletal } from "./opensim.ts";

const [verb, inPath, outPath] = Deno.args;
if (verb !== "pose" || !inPath || !outPath) {
  console.error("usage: run.ts pose <in.json> <out.json>");
  Deno.exit(2);
}

const input = JSON.parse(Deno.readTextFileSync(inPath)) as {
  model: string;
  poses: Record<string, number>[];
};
const model = new Musculoskeletal(Deno.readTextFileSync(input.model));
const out = { poses: input.poses.map((p) => model.pose(p)) };
Deno.writeTextFileSync(outPath, JSON.stringify(out));
console.log(`pose: ${out.poses.length} poses, ${model.bodies.length} bodies, ${model.muscles.length} muscles`);
