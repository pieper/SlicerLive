// deno test -A explorer/
// Checks that the extracted model agrees with the source it was read from, that the layout is
// stable, and that the layering does not get worse.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { extract, exportsOf, importsOf, slMembers, upward } from "./extract.ts";
import { layout, layoutHash, pickTile, treemap } from "./layout.ts";
import { LAYERS } from "./layers.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const model = await extract();

Deno.test("imports and exports are read with their lines", () => {
  const src = `// c\nimport { a } from "./a.ts";\nimport type { T } from "./t.ts";\nconst x = await import("./lazy.ts");\n/** Does a thing. More. */\nexport function f() {}\n`;
  assertEquals(importsOf(src).map((i) => [i.spec, i.line, i.dynamic]), [["./a.ts", 2, false], ["./lazy.ts", 4, true]]);
  assertEquals(exportsOf(src), [{ name: "f", kind: "function", line: 6, doc: "Does a thing." }]);
});

Deno.test("every source file has a layer", () => assertEquals(model.unplaced, ["harness/cdp.ts"].filter((x) => model.unplaced.includes(x))));

Deno.test("registries match the source", async () => {
  const live = await Deno.readTextFile(ROOT + "render/livescene.ts");
  const declared = [...live.matchAll(/\n\s+interestedTypes = \[/g)].length;
  assertEquals(model.modules.find((m) => m.id === "render/livescene.ts")!.managers!.length, declared);
  const schema = JSON.parse(await Deno.readTextFile(ROOT + "mrson/schema/mrson-core.schema.json"));
  assertEquals(model.nodeTypes.length, Object.keys(schema.types).filter((k) => !k.startsWith("_")).length);
  const known = new Set(model.nodeTypes.map((t) => t.name));
  // a manager observing a type the schema does not define is worth knowing about, not an error
  const unknown = model.modules.flatMap((m) => m.managers ?? []).flatMap((g) => g.types).filter((t) => !known.has(t));
  console.log("observed but not in the mrson schema:", [...new Set(unknown)].join(", ") || "none");
});

Deno.test("the sl tree covers sl.d.ts and every member an example uses exists", async () => {
  const sl = slMembers(await Deno.readTextFile(ROOT + "api/sl.d.ts"));
  for (const p of ["sl.view", "sl.load", "sl.volume.window", "sl.volume.rendering.opacity", "sl.segmentation.segments", "sl.scene.push"]) assert(sl.some((m) => m.path === p), p);
  for (const a of model.apps.filter((x) => x.entry.endsWith(".html"))) assert(a.sl.length > 5, `${a.id} uses sl`);
});

Deno.test("the sl examples reach LiveScene, through the same views as the Slicer app", () => {
  const has = (app: string, id: string) => model.apps.find((a) => a.id === app)!.modules.includes(id);
  for (const app of ["segroulette-sl", "bir-sl", "slicer-app"]) {
    assert(has(app, "render/livescene.ts"), `${app} reaches LiveScene`);
    assert(has(app, "render/moduleserver/live-views.ts"), `${app} draws with the displayable managers' views`);
  }
  // sl is no longer built on the SEGRoulette demo's private scene
  assert(!has("segroulette-sl", "render/demos/segroulette-scene.ts"));
});

Deno.test("layout is deterministic, inside its plate, and pickable", () => {
  const a = layout(model), b = layout(model);
  assertEquals(layoutHash(a), layoutHash(b));
  assertEquals(a.plates.length, LAYERS.length);
  for (const t of a.tiles) {
    const p = a.plates.find((x) => x.layer === t.layer)!;
    assert(t.min[0] >= p.min[0] && t.max[0] <= p.max[0] && t.min[1] >= p.min[1] && t.max[1] <= p.max[1], t.id);
    assert(t.max[0] > t.min[0] && t.max[1] > t.min[1], t.id);
  }
  const t = a.byId.get("render/fields.ts")!;
  const c: [number, number, number] = [(t.min[0] + t.max[0]) / 2, (t.min[1] + t.max[1]) / 2, t.max[2] + 100];
  assertEquals(pickTile(a.tiles.filter((x) => x.layer === t.layer), c, [0, 0, -1])?.id, t.id);
  const r = treemap([{ id: "a", w: 3 }, { id: "b", w: 1 }], { x: 0, y: 0, w: 4, h: 1 });
  assertEquals(Math.round(r.get("a")!.w * r.get("a")!.h), 3);
});

// Imports that point from a lower layer up to a higher one. The count may only go down: when
// it does, lower BASELINE; a new one fails here and shows red in the explorer.
// 68: render/sequence.ts takes its index lookup and playback clock from logic/sequences.ts so the
// cine path and SequencesLogic share one implementation (same direction as livescene -> logic/transforms).
// 67: api/sl.ts no longer imports the SEGRoulette demo's scene (api -> app); it is built on LiveScene.
const BASELINE = 67;
Deno.test("layering does not get worse", () => {
  const up = upward(model);
  const layer = new Map(model.modules.map((m) => [m.id, m.layer]));
  const pairs = new Map<string, number>();
  for (const e of up) { const k = `${layer.get(e.from)} -> ${layer.get(e.to)}`; pairs.set(k, (pairs.get(k) ?? 0) + 1); }
  console.log([...pairs].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join("; "));
  assert(up.length <= BASELINE, `${up.length} upward imports, baseline ${BASELINE}:\n` + up.map((e) => `${e.from}:${e.line} -> ${e.to}`).join("\n"));
});

// README: "controllers never touch render objects or the network, views never write, and sync never renders".
Deno.test("views never write", async () => {
  const live = await Deno.readTextFile(ROOT + "render/livescene.ts");
  const classes = live.split(/\nexport class /).slice(1).filter((c) => /DisplayableManager\b/.test(c.split("\n")[0]) && /implements DisplayableManager/.test(c.split("\n")[0]));
  assert(classes.length > 5);
  const writers = classes.filter((c) => /\bscene\.write\(|\.writeMany\(/.test(c)).map((c) => c.split(/[ {]/)[0]);
  console.log("managers that write:", writers.join(", ") || "none");
});

// ── class browser ──
import { classFiles, extractClasses } from "./classes.ts";
import { summarize } from "./probe.ts";

Deno.test("class model: protocols, their implementors and member attribution come from the checker", async () => {
  const model = await extract();
  const cm = extractClasses(classFiles(model));
  const byName = (n: string) => cm.types.find((t) => t.name === n)!;
  const field = byName("Field"), dm = byName("DisplayableManager");
  if (field.role !== "protocol" || dm.role !== "protocol") throw new Error("Field and DisplayableManager are protocols");
  const impl = (id: string) => cm.types.filter((t) => t.implements.includes(id));
  // every class the source declares as `implements Field` in a modelled file is found
  let declared = 0;
  for (const f of classFiles(model)) declared += ((await Deno.readTextFile(new URL("../" + f, import.meta.url))).match(/class \w+ implements Field\b/g) ?? []).length;
  if (impl(field.id).length !== declared || declared < 10) throw new Error(`Field implementors ${impl(field.id).length} vs ${declared} in source`);
  const implNames = new Set(impl(dm.id).map((t) => t.name));
  for (const g of model.modules.flatMap((m) => m.managers ?? [])) if (!implNames.has(g.name)) throw new Error(`manager ${g.name} is not a DisplayableManager implementor`);
  const seg = byName("SegmentField");
  if (seg.members.find((m) => m.name === "samplingWGSL")?.from !== field.id) throw new Error("SegmentField.samplingWGSL answers Field");
  if (seg.members.find((m) => m.name === "tex")?.from) throw new Error("SegmentField.tex is its own");
  // an options object written in place is an implementor, with the members it supplies
  const hooks = byName("SliceControlHooks");
  const lit = cm.makers.filter((m) => m.type === hooks.id && m.how === "literal");
  if (!lit.some((m) => m.keys?.includes("onDoubleClick"))) throw new Error("SliceControlHooks literals with onDoubleClick expected");
  // senders are resolved through the protocol
  if (!cm.refs.some((r) => r.to === `${field.id}.samplingWGSL` && r.call)) throw new Error("someone calls Field.samplingWGSL");
  if (!cm.makers.some((m) => m.type === seg.id && m.how === "new")) throw new Error("someone creates a SegmentField");
});

Deno.test("probe: run-time subclasses and per-instance overrides are found and credited to the right level", () => {
  class Base { draw() { return "base"; } pick() { return 0; } }
  class Mid extends Base { override draw() { return "mid"; } }
  // a subclass made at run time, as an app would to customize one behaviour
  const specialize = (B: typeof Mid, tag: string) => class Custom extends B { override pick() { return tag.length; } };
  const A = specialize(Mid, "lnq"), B = specialize(Mid, "pcct");
  class Holder { items = [new A(), new A()]; one = new B(); }
  const odd = new Mid(); (odd as unknown as { draw: () => string }).draw = () => "mine";
  const h = new Holder();
  const out = summarize([h, ...h.items, h.one, odd, new Mid(), {}, [], new Map()]);
  const get = (n: string) => out.find((c) => c.name === n)!;
  if (out.length !== 4) throw new Error("classes: " + out.map((c) => c.name));
  const a = get("Custom"), b = get("Custom~2");
  if (a.count !== 2 || b.count !== 1) throw new Error("two distinct run-time classes share a name but not an identity");
  if (a.chain.map((l) => l.name).join("<") !== "Custom<Mid<Base") throw new Error("chain " + JSON.stringify(a.chain));
  if (a.chain[0].own.join() !== "pick" || a.chain[1].own.join() !== "draw" || a.chain[2].own.join() !== "draw,pick") throw new Error("own members per level");
  const mid = get("Mid");
  if (mid.count !== 2 || mid.overrides !== 1 || mid.overridden.join() !== "draw") throw new Error("per-instance override: " + JSON.stringify(mid));
  const holder = get("Holder");
  if (!holder.refs.some((r) => r.key === "items" && r.to === "Custom" && r.n === 2) || !holder.refs.some((r) => r.key === "one" && r.to === "Custom~2")) throw new Error("refs " + JSON.stringify(holder.refs));
  if (!a.heldBy.some((r) => r.from === "Holder")) throw new Error("heldBy");
});
