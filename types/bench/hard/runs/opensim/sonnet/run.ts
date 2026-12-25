import { OsimModel } from "./osim.ts";

const cache = new Map<string, OsimModel>();
function load(path: string): OsimModel {
  let m = cache.get(path);
  if (!m) { m = OsimModel.parse(Deno.readTextFileSync(path)); cache.set(path, m); }
  return m;
}

export function pose(input: { model: string; poses: Record<string, number>[] }) {
  const m = load(input.model);
  return { poses: input.poses.map((p) => m.pose(p)) };
}

if (import.meta.main) {
  const [verb, inp, out] = Deno.args;
  if (verb === "pose") {
    const res = pose(JSON.parse(Deno.readTextFileSync(inp)));
    Deno.writeTextFileSync(out, JSON.stringify(res));
    console.log(`pose: ${res.poses.length} poses`);
  } else {
    console.error("usage: run.ts pose <in.json> <out.json>");
    Deno.exit(2);
  }
}
