// Scene check for unit.ts: create a model node, pose it with setCoordinate, check the recorded op.
//   deno test -A --unstable-webgpu scene_test.ts   (run from this directory)
import { assert, assertEquals } from "jsr:@std/assert@1";
import { LiveScene } from "/Users/pieper/slicer/SlicerLive/render/livescene.ts";
import type { Op } from "/Users/pieper/slicer/SlicerLive/render/liveops.ts";
import { coreRegistry } from "/Users/pieper/slicer/SlicerLive/types/deno.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
Deno.test("MusculoskeletalModel: create, setCoordinate records an op", () => {
  const reg = coreRegistry();
  const r = reg.define(Deno.readTextFileSync(new URL("./unit.ts", import.meta.url)), { unit: "unit" });
  assert(r.ok, JSON.stringify(r.diagnostics));
  const live = new LiveScene("http://x/", []);
  const ops: Op[] = [];
  live.subscribe((c) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
  const scene = reg.attach(live);
  const m = scene.create(reg.class("MusculoskeletalModel"), { name: "gait", modelPath: "/x/gait2392.osim" }) as Any;
  m.setCoordinate("pelvis_tx", 0.5);
  assertEquals(m.coordinates.pelvis_tx, 0.5);
  assert(ops.some((o: Any) => o.op === "cmd" && o.cmd === "setCoordinate"), JSON.stringify(ops));
  console.log("ops:", JSON.stringify(ops.map((o: Any) => o.op + ":" + (o.cmd ?? o.path ?? ""))));
});
