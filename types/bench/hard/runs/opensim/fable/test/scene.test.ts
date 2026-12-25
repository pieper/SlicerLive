// deno test -A --no-check types/bench/hard/runs/opensim/fable/test/scene.test.ts
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { LiveScene } from "../../../../../../../render/livescene.ts";
import { coreRegistry } from "../../../../../../deno.ts";
import { modelNodeFields } from "../scene.ts";
import { parseOsim } from "../opensim.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const D = "/Users/pieper/slicer/SlicerLive/types/bench/hard/data/opensim/";
Deno.test("MusculoskeletalModel + Motion in a scene", () => {
  const reg = coreRegistry(), live = new LiveScene("http://x/", []), ops: Any[] = [];
  live.subscribe((c: Any) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
  const scene = reg.attach(live);
  const r = reg.define(Deno.readTextFileSync(new URL("../unit.ts", import.meta.url)), { unit: "unit" });
  assert(r.ok, JSON.stringify(r.diagnostics));
  // bare node
  const bare = scene.create("MusculoskeletalModel") as Any;
  bare.setCoordinate("knee_angle_r", 0.5);
  assertEquals(bare.coordinates, { knee_angle_r: 0.5 });
  assertEquals(ops.at(-1).op, "cmd"); assertEquals(ops.at(-1).cmd, "setCoordinate"); assertEquals(ops.at(-1).args, { name: "knee_angle_r", value: 0.5 });
  // node filled from the file
  const model = parseOsim(Deno.readTextFileSync(D + "Rajagopal2016.osim"));
  const m = scene.create("MusculoskeletalModel", modelNodeFields(model, D + "Rajagopal2016.osim")) as Any;
  assertEquals(scene.check(), []);
  m.setCoordinate("knee_angle_r", 1.0);
  assertEquals([m.coordinates.knee_angle_r, m.coordinates.knee_angle_r_beta], [1, 1]);
  assertThrows(() => m.setCoordinate("nope", 1), RangeError);
  assertThrows(() => m.setCoordinate("knee_angle_r_beta", 1), RangeError);
  assertThrows(() => m.setCoordinate("subtalar_angle_r", 0.1), RangeError);
  m.setCoordinate("knee_angle_r", 99); assertEquals(m.coordinates.knee_angle_r, 2.0943999999999998);
  assertEquals(m.degreesOfFreedom, 39 - 2 - 8);
  const mo = scene.create("Motion", { model: m }) as Any;
  mo.setSamples([0, 1], { hip_flexion_r: [0, 1], knee_angle_r: [0.2, 0.4] });
  mo.seek(0.25);
  assertEquals(mo.sample().hip_flexion_r, 0.25);
  const n = ops.length;
  assertEquals(mo.apply(), 2);
  assertEquals(ops.length, n + 1); assertEquals(ops.at(-1).cmd, "setCoordinates");
  assertEquals(m.coordinates.hip_flexion_r, 0.25); assert(Math.abs(m.coordinates.knee_angle_r_beta - 0.25) < 1e-12);
  assert(mo.model === m);
  m.resetPose(); assertEquals(m.coordinates.pelvis_ty, 0.94);
  // a second peer replaying the ops ends in the same state
  const live2 = new LiveScene("http://y/", []), scene2 = reg.attach(live2);
  for (const op of ops) assertEquals(scene2.receive(op), []);
  assertEquals((scene2.get(m.id) as Any).coordinates, m.coordinates);
});
