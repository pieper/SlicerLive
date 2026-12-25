// deno test -A --no-check types/
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { LiveScene } from "../render/livescene.ts";
import type { Op } from "../render/liveops.ts";
import { coreRegistry, read } from "./deno.ts";
import { SceneTypeError, type TypedScene, type TypeRegistry } from "./registry.ts";

const here = new URL(".", import.meta.url).pathname;
// deno-lint-ignore no-explicit-any
type Any = any;
const setup = (opts?: { share?: boolean; adopt?: boolean }) => {
  const reg = coreRegistry(), live = new LiveScene("http://x/", []), ops: Op[] = [];
  live.subscribe((c) => { if (c.op) ops.push(JSON.parse(JSON.stringify(c.op))); });
  return { reg, live, ops, scene: reg.attach(live, opts) };
};
const lnq = (reg: TypeRegistry) => { const r = reg.define(read("examples/lnq-lesion.ts")); assert(r.ok, JSON.stringify(r.diagnostics)); return r; };
const messages = (f: () => unknown) => { try { f(); } catch (e) { return (e as Error).message; } return ""; };

Deno.test("core types: the generated field tables equal the hand-written ones in mrson/schema", () => {
  const { reg } = setup();
  const schema = JSON.parse(Deno.readTextFileSync(here + "../mrson/schema/mrson-core.schema.json")).types;
  for (const [cls, wire] of [["Markup", "markup"], ["Segmentation", "segmentation"], ["Interaction", "interaction"]]) {
    const mine = reg.table(cls), theirs = schema[wire].fields as Record<string, Record<string, unknown>>;
    assertEquals(Object.keys(mine).sort(), Object.keys(theirs).sort(), `${wire}: same fields`);
    for (const [name, t] of Object.entries(theirs)) { const { doc: _d, ...want } = t; assertEquals(mine[name] as unknown, want, `${wire}.${name}`); }
    assertEquals(reg.type(cls).wireType, wire);
  }
});

Deno.test("existing scenes fit: the captured Slicer fixture has no issues", () => {
  const { reg, live, scene } = setup();
  const doc = JSON.parse(Deno.readTextFileSync(here + "../mrson/fixtures/slicer-app-state.mrson.json"));
  for (const [id, n] of Object.entries(doc.nodes)) live.nodes.set(id, n as never);
  assertEquals(scene.check(), []);
  const i = scene.all(reg.class("Interaction"))[0] as Any;
  assertEquals(i.mode, "viewTransform");
});

Deno.test("a subtype defined at run time: fields, an overridden command, super, a getter", () => {
  const { reg, ops, scene } = setup();
  const r = lnq(reg);
  assertEquals(r.defined, [{ name: "LnqLesion", change: "new", version: 1 }]);
  const L = reg.class("LnqLesion"), a = scene.create(L, { name: "L1" }) as Any;
  assertEquals([a.type, a.subtype, a.status, a.markupType], ["markup", "LnqLesion", "unreviewed", "fiducial"]);
  a.addControlPoint([0, 0, 0]); a.addControlPoint([3, 4, 0]);
  assertEquals([a.diameter, a.markupType, a.enlarged], [5, "line", false]);
  assertThrows(() => a.addControlPoint([1, 1, 1]), RangeError, "one line");
  assertEquals(a.controlPoints.length, 2);
  a.accept("ok"); a.status = "rejected";
  // every change is an op: commands carry their arguments by name, assignments are patches
  assertEquals(ops.map((o) => o.op), ["put", "cmd", "cmd", "cmd", "patch"]);
  assertEquals(ops[1], { op: "cmd", id: a.id, cmd: "addControlPoint", args: { position: [0, 0, 0] }, origin: "local", v: 2, role: "human" } as Any);
  assertEquals((ops[0] as Any).node.controlPoints, [], "the put op is not changed by later commands");
  // an op is explained by the declaration it exercises
  assertEquals(reg.explain(ops[1], scene)?.type, "LnqLesion");
  assertEquals(reg.explain({ op: "cmd", id: a.id, cmd: "removeControlPoint", args: { index: 0 } }, scene)?.type, "Markup");
  assertEquals(reg.explain(ops[4], scene), { type: "LnqLesion", member: "status", kind: "field", unit: "LnqLesion", line: 3 });
  // instances are the nodes; a plain markup is a Markup, and both are Markups
  const m = scene.create(reg.class("Markup")) as Any;
  assert(a instanceof L && a instanceof reg.class("Markup") && !(m instanceof L));
  assertEquals([scene.all(reg.class("Markup")).length, scene.all(L).length], [2, 1]);
  assert(scene.get(a.id) === a);
});

Deno.test("values are checked where they enter", () => {
  const { reg, live, scene } = setup(); lnq(reg);
  const a = scene.create("LnqLesion") as Any;
  assert(messages(() => a.status = "maybe").includes('expected one of "unreviewed", "accepted", "rejected", got "maybe"'));
  assert(messages(() => a.setControlPoint("0", [1, 2, 3])).includes("#/args/index: expected a whole number"));
  assert(messages(() => a.controlPoints.push({ position: [0, 0, 0] })).includes("read-only"));
  assert(messages(() => scene.create("LnqLesion", { staus: "accepted" })).includes('has no field "staus"'));
  assert(messages(() => scene.create("LnqLesion", { color: [1, 0, 0] })).includes("#/color: expected 4 items, got 3"));
  // ops from a peer
  a.addControlPoint([0, 0, 0]);
  const before = JSON.stringify(live.nodes.get(a.id));
  assertEquals(scene.receive({ op: "patch", id: a.id, path: "#/controlPoints/0/position", value: [1, 2] }).map((i) => i.message), ["expected 3 items, got 2"]);
  assertEquals(scene.receive({ op: "cmd", id: a.id, cmd: "reject", args: {} }).map((i) => i.path), ["#/args/comment"]);
  assert(scene.receive({ op: "cmd", id: a.id, cmd: "explode" }).length === 1);
  assertEquals(scene.receive({ op: "put", id: "x", node: { type: "markup", id: "x", subtype: "LnqLesion", status: 3 } as Any }).map((i) => i.path), ["#/status"]);
  assertEquals(JSON.stringify(live.nodes.get(a.id)), before);
  assert(!live.nodes.has("x"));
  // and a good one goes through, unknown fields allowed (the model is open)
  assertEquals(scene.receive({ op: "put", id: "y", node: { type: "markup", id: "y", subtype: "LnqLesion", status: "accepted", extra: 1 } as Any }), []);
  assertEquals((scene.get("y") as Any).status, "accepted");
  assertEquals(scene.receive({ op: "cmd", id: "y", cmd: "addControlPoint", args: { position: [1, 2, 3] } }), []);
  assertEquals((scene.get("y") as Any).controlPoints.length, 1);
});

Deno.test("replacing a method takes effect on nodes that already exist; changing fields is a new version", () => {
  const { reg, live, scene } = setup(); lnq(reg);
  const L = reg.class("LnqLesion"), a = scene.create(L) as Any;
  a.addControlPoint([0, 0, 0]);
  const r = reg.replaceMember("LnqLesion", `override addControlPoint(position: Vec3, label?: string): void { super.addControlPoint(position, label ?? "end " + (this.controlPoints.length + 1)); }`);
  assertEquals([r.ok, r.defined], [true, [{ name: "LnqLesion", change: "methods", version: 1 }]]);
  a.addControlPoint([1, 0, 0]); a.addControlPoint([2, 0, 0]);
  assertEquals(a.controlPoints.map((p: Any) => p.label), [undefined, "end 2", "end 3"]);
  assert(a instanceof L && reg.class("LnqLesion") === L, "the class is the same object");
  // a getter too, and a base-class method through a subclass's super
  reg.replaceMember("LnqLesion", `get diameter(): Mm { return -1; }`);
  assertEquals(a.diameter, -1);
  const base = reg.replaceMember("Markup", `addControlPoint(position: Vec3, label?: string): void { this.controlPoints.push({ position, label: (label ?? "") + "!" }); }`);
  assert(base.ok, JSON.stringify(base.diagnostics));
  a.addControlPoint([3, 0, 0]);
  assertEquals(a.controlPoints.at(-1).label, "end 4!");
  // fields: a narrower enum makes this a new version, and the node that no longer fits is reported
  a.status = "rejected";
  const f = reg.replaceMember("LnqLesion", `status: "unreviewed" | "accepted" = "unreviewed";`);
  assert(!f.ok && f.diagnostics[0].message.includes('"rejected"'), "the checker refuses it while a method still assigns rejected");
  const src = reg.units.get("LnqLesion")!.source.replace(/reject\(comment: string\): void \{[^}]*\}/, "").replace('"unreviewed" | "accepted" | "rejected"', '"unreviewed" | "accepted"');
  const g = reg.define(src, { unit: "LnqLesion" });
  assertEquals([g.ok, g.defined[0].change, g.defined[0].version], [true, "fields", 2]);
  assertEquals(g.invalid.map((x) => [x.id, x.issues[0].path]), [[a.id, "#/status"]]);
  assertEquals(a.reject, undefined, "a removed method is gone from existing handles");
  assertEquals((live.nodes.get(a.id) as Any).status, "rejected", "data is reported, not rewritten");
});

Deno.test("code is checked when it first appears; unchecked code is contained", () => {
  const { reg, scene } = setup(); lnq(reg);
  const bad = `class Flag extends Markup {\n  level: Int = 0;\n  raise(): void { this.level = "high"; }\n}`;
  const r = reg.define(bad);
  assertEquals([r.ok, r.diagnostics[0].line, r.diagnostics[0].unit], [false, 3, "Flag"]);
  assert(r.diagnostics[0].message.includes("not assignable"));
  assert(!reg.types.has("Flag"));
  assert(reg.define(`class Ok extends Markup { n: Int = 0; bump(): void { this.n++; } }`).ok, "a refused unit leaves the registry usable");
  // installed anyway: the command runs, breaks its node, and is undone
  const u = reg.define(bad, { check: false });
  assert(u.ok && u.diagnostics.length === 1 && !reg.type("Flag").checked);
  const f = scene.create("Flag") as Any;
  assert(messages(() => f.raise()).includes("#/level: expected a whole number"));
  assertEquals(f.level, 0);
  // outside the subset
  const m = (src: string) => reg.define(src, { unit: "T" }).diagnostics.map((d) => d.message).join("|");
  assert(m(`class T extends Markup { constructor() { super(); } }`).includes("no constructor"));
  assert(m(`class T extends Markup { x: any; }`).includes("`any` turns checking off"));
  assert(m(`function f() {}\nclass T extends Markup {}`).includes("static method"));
  assert(m(`class T extends Markup { x: number; }`).includes("needs a default"));
  assert(m(`class T extends Markup { async go(): Promise<void> {} }`) === "", "an async method returns a promise, so it is a query");
  assert(m(`class T extends Nope {}`).includes("not a defined node class"));
  assert(m(`class Markup extends SceneNode {}`).includes('already defined in unit "Markup"'));
  assert(m(`class T extends Markup { addControlPoint(position: Vec3): void {} }`).includes("override"));
});

Deno.test("links are refs; observers hear adds, changes and removals", () => {
  const { reg, live, scene } = setup(); lnq(reg);
  const i = scene.create("Interaction") as Any, a = scene.create("LnqLesion") as Any, seg = scene.create("Segmentation", { segments: [{ labelValue: 1, name: "node" }] }) as Any;
  const seen: string[] = [];
  const stop = scene.observe("Markup", (e) => seen.push(`${e.kind} ${e.id}`));
  a.segmentation = seg;
  assertEquals((live.nodes.get(a.id) as Any).refs, { segmentation: [seg.id] });
  assert(a.segmentation === seg);
  i.startPlacing(a, true);
  assertEquals([i.mode, i.placing === a, i.placeModePersistence], ["place", true, true]);
  const b = scene.create("Markup") as Any;
  seg.delete(); a.delete();
  assertEquals(a.exists, false);
  assertEquals(i.placing, undefined, "a link to a deleted node reads as undefined");
  assert(messages(() => a.status).includes("has been deleted"));
  assertEquals(seen, [`changed ${a.id}`, `added ${b.id}`, `removed ${a.id}`]);
  stop();
  assertEquals(scene.live().classes.find((c) => c.name === "Interaction")!.count, 1);
});

Deno.test("a peer without the subtype reads the node as its parent; with shared definitions it runs the same code", () => {
  const A = setup({ share: true }); lnq(A.reg);
  const plainPeer = setup(), adopting = setup({ adopt: true });
  A.live.subscribe((c) => { if (c.op) for (const p of [plainPeer, adopting]) p.scene.receive(JSON.parse(JSON.stringify(c.op))); });
  const a = A.scene.create("LnqLesion") as Any;
  a.addControlPoint([0, 0, 0]); a.addControlPoint([0, 6, 8]);
  const there = plainPeer.scene.get(a.id) as Any;
  assertEquals([there.constructor.name, there.controlPoints.length, there.length], ["Markup", 2, 10]);
  assertEquals(there.markupType, "fiducial", "…but it ran Markup's addControlPoint, not the override, so the two scenes differ");
  // the definition was published before the peers were connected, so a peer that only hears ops lacks it;
  // one that is given the scene (definitions included) has the class and the same data
  assert(!adopting.reg.types.has("LnqLesion"));
  const late = setup({ adopt: true });
  for (const [id, n] of A.live.nodes) late.live.nodes.set(id, JSON.parse(JSON.stringify(n)));
  const late2 = late.reg.attach(late.live, { adopt: true });
  assertEquals((late2.get(a.id) as Any).diameter, 10);
  assertEquals(JSON.stringify(late.live.nodes.get(a.id)), JSON.stringify(A.live.nodes.get(a.id)));
});

Deno.test("the class browser's model is read from the running definitions", () => {
  const { reg } = setup(); lnq(reg);
  const cm = reg.classModel(), t = (n: string) => cm.types.find((x) => x.name === n)!;
  assertEquals(t("LnqLesion").extends, ["units/Markup.ts#Markup"]);
  assertEquals(t("Markup").extends, ["prelude.d.ts#SceneNode"]);
  assert(t("LnqLesion").dynamic && !t("Markup").dynamic);
  assertEquals(t("LnqLesion").members.find((m) => m.name === "addControlPoint")!.from, "units/Markup.ts#Markup");
  assert(cm.refs.some((r) => r.to === "units/Markup.ts#Markup.addControlPoint" && r.in === "units/LnqLesion.ts#LnqLesion.addControlPoint"), "super call is a sender");
  assert(reg.source("units/LnqLesion.ts")!.includes("class LnqLesion"));
});

Deno.test("Python reads the export and reaches the same verdicts", async () => {
  const { reg, scene } = setup(); lnq(reg);
  const nodes = [
    { type: "markup", id: "ok", subtype: "LnqLesion", status: "accepted", controlPoints: [{ position: [1, 2, 3] }] },
    { type: "markup", id: "bad", subtype: "LnqLesion", status: "x", controlPoints: [{ position: [1, 2] }, {}], color: "red", refs: { segmentation: ["a", "b"] } },
    { type: "segmentation", id: "seg", segments: [{ labelValue: 1.5, name: "n" }], dims: [1, 2], zarr: { shape: [1, 1, 1], chunks: [1, 1, 1], chunkGrid: [1, 1, 1], dtype: "<i2", bytes: "12" } },
    { type: "interaction", id: "i", mode: "fly", placeModePersistence: null },
    { type: "unknownType", id: "u", anything: true },
  ];
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/types.json`, JSON.stringify(reg.export()));
  await Deno.writeTextFile(`${dir}/nodes.json`, JSON.stringify(nodes));
  const out = await new Deno.Command("python3", { args: [here + "check.py", `${dir}/types.json`, `${dir}/nodes.json`], stdout: "piped", stderr: "piped" }).output();
  assertEquals(new TextDecoder().decode(out.stderr), "");
  const py = new TextDecoder().decode(out.stdout).trim().split("\n").map((l) => JSON.parse(l));
  const js = nodes.map((n) => { const t = reg.typeOf(n); return { id: n.id, type: t?.name ?? null, issues: [...new Set((t?.check(n) ?? []).map((i) => i.path))].sort() }; });
  assertEquals(py, js);
  assertEquals(js[0].issues, []); assert(js[1].issues.length >= 5 && js[2].issues.length === 2 && js[3].issues.length === 2);
  void scene; void SceneTypeError; void ({} as TypedScene);
});
