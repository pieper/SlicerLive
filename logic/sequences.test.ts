// T1 unit: Sequences in a LiveScene == 3D Slicer's vtkMRMLSequenceNode / vtkMRMLSequenceBrowserNode /
// vtkSlicerSequencesLogic.
//
// The expected values in the first half are not written by hand: sequences.truth.json is what
// Slicer itself answered (mrson/fixtures/capture_sequences.py), and the scene the tests run on is
// the one Slicer serialized (mrson/fixtures/slicer-sequences.mrson.json). The second half checks
// how the feature sits in the LiveScene architecture, which Slicer has no counterpart for.
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { type Change, type DisplayableManager, LiveScene } from "../render/livescene.ts";
import type { MrsonNode } from "../render/mrson.ts";
import {
  insertPosition, isCompatibleForBrowsing, itemNumberFromIndexValue, nextItemNumber, playbackIncrement,
  proxyNodeName, type SequenceBrowserNode, type SequenceNode, SequencesLogic, withDataNodeAtValue,
  withIndexValueUpdated, withoutDataNodeAtValue,
} from "./sequences.ts";

const here = new URL(".", import.meta.url);
const truth = JSON.parse(await Deno.readTextFile(new URL("sequences.truth.json", here)));
const fixture = JSON.parse(
  await Deno.readTextFile(new URL("../mrson/fixtures/slicer-sequences.mrson.json", here)),
) as { nodes: Record<string, MrsonNode> };
const ID = truth.ids as { T: string; F: string; browser: string; proxyT: string; proxyF: string };

class Recorder implements DisplayableManager {
  interestedTypes = ["transform", "markup"];
  seen: string[] = [];
  onNodeAdded(node: MrsonNode) { this.seen.push(node.id); }
}

/** The Slicer-serialized scene in a fresh LiveScene with the sequences logic attached. */
function load(authority: "local" | "all" = "local") {
  const manager = new Recorder();
  const scene = new LiveScene("http://x/mrson/", [manager]);
  for (const [id, n] of Object.entries(fixture.nodes)) scene.nodes.set(id, structuredClone(n));
  const logic = new SequencesLogic(scene, { authority });
  const changes: Change[] = [];
  scene.subscribe((c) => changes.push(c));
  return { scene, logic, manager, changes };
}
const seqT = () => fixture.nodes[ID.T] as SequenceNode;
const points = (n: MrsonNode | Record<string, unknown> | undefined) =>
  ((n?.controlPoints ?? []) as { position: number[] }[]).map((c) => c.position);
function observed(scene: LiveScene) {
  return {
    selected: (scene.nodes.get(ID.browser) as SequenceBrowserNode).selectedItemNumber,
    fIndex: (scene.nodes.get(ID.F) as SequenceNode).items.map((i) => i.index),
    toParent: scene.nodes.get(ID.proxyT)!.toParent,
    points: points(scene.nodes.get(ID.proxyF)),
  };
}

// ── against Slicer ───────────────────────────────────────────────────────────

Deno.test("fixture: Slicer's serializer emits a sequence, a browser and its proxies", () => {
  const t = seqT();
  assertEquals(t.type, "sequence");
  assertEquals(t.items.map((i) => i.index), truth.tIndex);
  assertEquals([t.indexName, t.indexUnit, t.indexType, t.numericIndexValueTolerance], ["time", "s", "numeric", 0.001]);
  for (const item of t.items) {
    assertEquals(item.node.type, "transform");
    assert(!("id" in item.node) && !("refs" in item.node) && !("toWorld" in item.node), "item nodes carry no identity");
  }
  const b = fixture.nodes[ID.browser] as SequenceBrowserNode;
  assertEquals(b.sequences.map((s) => [s.sequence, s.proxy]), [[ID.T, ID.proxyT], [ID.F, ID.proxyF]]);
  assertEquals(b.selectedItemNumber, 0);
});

Deno.test("itemNumberFromIndexValue == GetItemNumberFromIndexValue (exact and not)", () => {
  const t = seqT();
  for (const row of truth.lookup as { value: string; exact: number; before: number }[]) {
    assertEquals(itemNumberFromIndexValue(t.items, row.value, t, true), row.exact, `exact ${JSON.stringify(row.value)}`);
    assertEquals(itemNumberFromIndexValue(t.items, row.value, t, false), row.before, `before ${JSON.stringify(row.value)}`);
  }
});

Deno.test("withDataNodeAtValue == SetDataNodeAtValue (sorted insert, replace within tolerance)", () => {
  const t = seqT();
  for (const row of truth.insert as { value: string; index: string[] }[]) {
    const out = withDataNodeAtValue(t.items, { index: row.value, node: { type: "transform" } }, t);
    assertEquals(out.map((i) => i.index), row.index, `insert ${row.value}`);
  }
  assertEquals(t.items.length, truth.tIndex.length, "input not mutated");
});

Deno.test("nextItemNumber == SelectNextItem (wrap, rewind, stop)", () => {
  type Row = { looped: boolean; start: number; increment: number; returned: number; selected: number; playbackActive: boolean };
  for (const row of truth.selectNext as Row[]) {
    const r = nextItemNumber(row.start, truth.tIndex.length, row.increment, row.looped);
    const label = `start ${row.start} inc ${row.increment} looped ${row.looped}`;
    assertEquals(r.selectedItemNumber, row.selected, label);
    assertEquals(r.selectedItemNumber, row.returned, label);
    assertEquals(!r.stopPlayback, row.playbackActive, label + " playback");
  }
});

Deno.test("browsing: proxies and sequence == Slicer for every missing-item mode x saveChanges", () => {
  type Step = { selected: number; fIndex: string[]; toParent: number[]; points: number[][] };
  let compared = 0;
  for (const run of truth.browse as { saveChanges: boolean; missingItemMode: string; steps: Step[] }[]) {
    const { scene, logic } = load();
    scene.write({ op: "patch", id: ID.browser, path: "#/sequences/1/saveChanges", value: run.saveChanges });
    scene.write({ op: "patch", id: ID.browser, path: "#/sequences/1/missingItemMode", value: run.missingItemMode });
    const label = `${run.missingItemMode} saveChanges=${run.saveChanges}`;
    assertEquals(observed(scene), run.steps[0], `${label} step 0`);
    (truth.order as number[]).forEach((item, k) => {
      logic.setSelectedItemNumber(ID.browser, item);
      assertEquals(observed(scene), run.steps[k + 1], `${label} step ${k + 1} (item ${item})`);
      compared++;
    });
  }
  assertEquals(compared, 60);
});

Deno.test("overwriteProxyName == Slicer's proxy names in both index display modes", () => {
  const { scene, logic } = load();
  scene.write({ op: "patch", id: ID.browser, path: "#/sequences/0/overwriteProxyName", value: true });
  scene.write({ op: "patch", id: ID.browser, path: "#/sequences/1/overwriteProxyName", value: true });
  for (const row of truth.names as { mode: string; selected: number; T: string; F: string }[]) {
    scene.write({ op: "patch", id: ID.browser, path: "#/indexDisplayMode", value: row.mode });
    logic.setSelectedItemNumber(ID.browser, row.selected);
    assertEquals(scene.nodes.get(ID.proxyT)!.name, row.T);
    assertEquals(scene.nodes.get(ID.proxyF)!.name, row.F);
  }
  assertEquals(proxyNodeName({ name: "T", items: [] }, "0.5", 1), "T [time=0.5s]");
});

Deno.test("saveChanges: a proxy edit is stored (or reverted) as in UpdateSequencesFromProxyNodes", () => {
  type Row = { missingItemMode: string; selected: number; edit: number[]; stored: { index: string; points: number[][] }[]; proxyPoints: number[][] };
  for (const row of truth.writeBack as Row[]) {
    const { scene, logic } = load();
    scene.write({ op: "patch", id: ID.browser, path: "#/sequences/1/saveChanges", value: true });
    scene.write({ op: "patch", id: ID.browser, path: "#/sequences/1/missingItemMode", value: row.missingItemMode });
    logic.setSelectedItemNumber(ID.browser, row.selected);
    const proxy = scene.nodes.get(ID.proxyF)!;
    const edited = [...(proxy.controlPoints as unknown[]), { label: "new", position: row.edit, selected: true }];
    scene.write({ op: "patch", id: ID.proxyF, path: "#/controlPoints", value: edited });
    const label = `${row.missingItemMode} item ${row.selected}`;
    const f = scene.nodes.get(ID.F) as SequenceNode;
    assertEquals(f.items.map((i) => ({ index: i.index, points: points(i.node) })), row.stored, label + " stored");
    assertEquals(points(scene.nodes.get(ID.proxyF)), row.proxyPoints, label + " proxy");
  }
});

// ── index functions beyond what the capture covers ───────────────────────────

Deno.test("text index: string equality only, insertion order, no sorting", () => {
  const idx = { indexType: "text" as const };
  let items: { index: string }[] = [];
  for (const v of ["rest", "stress", "10", "9"]) items = withDataNodeAtValue(items, { index: v }, idx);
  assertEquals(items.map((i) => i.index), ["rest", "stress", "10", "9"]);
  assertEquals(itemNumberFromIndexValue(items, "stress", idx), 1);
  assertEquals(itemNumberFromIndexValue(items, "9.0", idx), -1);
  assertEquals(itemNumberFromIndexValue(items, "nothing", idx, false), -1);
  assertEquals(insertPosition(items, "0", idx), 4);
});

Deno.test("remove and rename an item; a numeric rename re-sorts, a clash is refused", () => {
  const t = seqT();
  assertEquals(withoutDataNodeAtValue(t.items, "1", t).map((i) => i.index), ["0", "0.5", "1.5", "2"]);
  assert(withoutDataNodeAtValue(t.items, "7", t) === t.items, "no match returns the same array");
  assertEquals(withIndexValueUpdated(t.items, "0.5", "1.75", t)!.map((i) => i.index), ["0", "1", "1.5", "1.75", "2"]);
  assertEquals(withIndexValueUpdated(t.items, "0.5", "1", t), null);
  assertEquals(withIndexValueUpdated(t.items, "7", "8", t), null);
});

Deno.test("compatibility for browsing is exactly index name, unit and type", () => {
  const a = { indexName: "time", indexUnit: "s", indexType: "numeric" as const };
  assert(isCompatibleForBrowsing(a, {}), "defaults are time / s / numeric");
  assert(!isCompatibleForBrowsing(a, { ...a, indexUnit: "ms" }));
  assert(!isCompatibleForBrowsing(a, { ...a, indexName: "phase" }));
  assert(!isCompatibleForBrowsing(a, { ...a, indexType: "text" }));
});

// ── the fit in LiveScene ─────────────────────────────────────────────────────

Deno.test("a scrub is one op on the browser; proxies follow as ordinary derived ops", () => {
  const { scene, logic, manager, changes } = load();
  logic.setSelectedItemNumber(ID.browser, 3);
  const ops = changes.map((c) => c.op!);
  assertEquals(ops.map((o) => [o.id, o.op, (o as { path?: string }).path, o.role]), [
    [ID.browser, "patch", "#/selectedItemNumber", "human"],
    [ID.proxyT, "patch", "#/toParent", "automated"],
    [ID.proxyF, "patch", "#/controlPoints", "automated"],
  ]);
  assert(changes.every((c) => c.origin === scene.origin && c.op), "all local, all carry the op for LiveSync");
  assertEquals(manager.seen, [ID.proxyT, ID.proxyF], "displayable managers saw the proxies change, nothing else");
});

Deno.test("only what differs is written: re-selecting, or an unrelated browser field, writes nothing", () => {
  const { scene, logic, changes } = load();
  logic.setSelectedItemNumber(ID.browser, 0);
  assertEquals(changes.length, 0, "already selected");
  scene.write({ op: "patch", id: ID.browser, path: "#/playbackRateFps", value: 25 });
  assertEquals(changes.map((c) => c.id), [ID.browser], "no proxy op");
  logic.setSelectedItemNumber(ID.browser, 1);   // T moves; F has no item at 0.5 and stays on item 0
  assertEquals(changes.slice(1).map((c) => c.id), [ID.browser, ID.proxyT]);
});

Deno.test("content is copied, identity and graph position are not", () => {
  const { scene, logic } = load();
  scene.write({ op: "patch", id: ID.proxyT, path: "#/refs", value: { parent: ["world"] } });
  scene.write({ op: "patch", id: ID.proxyT, path: "#/name", value: "Probe" });
  const display = scene.nodes.get(ID.proxyF)!.refs!.display;
  logic.setSelectedItemNumber(ID.browser, 4);
  const t = scene.nodes.get(ID.proxyT)!;
  assertEquals([t.id, t.name, t.refs, (t.toParent as number[])[3]], [ID.proxyT, "Probe", { parent: ["world"] }, 20]);
  assertEquals(scene.nodes.get(ID.proxyF)!.refs!.display, display, "the proxy keeps its own display node");
});

Deno.test("a sequence edit reaches the proxy that is showing that item", () => {
  const { scene, logic } = load();
  const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 42, 0, 0, 0, 1];
  logic.setDataNodeAtValue(ID.T, { type: "transform", toParent: moved }, "0");
  assertEquals(scene.nodes.get(ID.proxyT)!.toParent, moved, "item 0 is selected");
  logic.setDataNodeAtValue(ID.T, { type: "transform", toParent: moved }, "0.25");
  assertEquals((scene.nodes.get(ID.T) as SequenceNode).items.map((i) => i.index), ["0", "0.25", "0.5", "1", "1.5", "2"]);
});

Deno.test("authority: a remote browser change is derived by the peer that made it, not here", () => {
  const remote = { op: "patch", id: ID.browser, path: "#/selectedItemNumber", value: 4, origin: "peer", v: 9 } as const;
  const follower = load("local");
  follower.scene.applyRemote(remote);
  assertEquals((follower.scene.nodes.get(ID.proxyT)!.toParent as number[])[3], 0, "waits for the peer's proxy ops");
  assertEquals(follower.changes.filter((c) => c.op).length, 0, "and sends nothing back");
  const authority = load("all");
  authority.scene.applyRemote(remote);
  assertEquals((authority.scene.nodes.get(ID.proxyT)!.toParent as number[])[3], 20, "authority 'all' derives it");
});

Deno.test("two places converge: replicating one place's ops reproduces its proxies", () => {
  const a = load();
  const b = load();
  a.scene.subscribe((c) => { if (c.op) b.scene.applyRemote({ ...c.op, origin: "a" }); });
  a.logic.setSelectedItemNumber(ID.browser, 2);
  a.logic.selectNextItem(ID.browser, 2);
  assertEquals(observed(b.scene), observed(a.scene));
  assertEquals(b.changes.filter((c) => c.op).length, 0, "the follower originated nothing (no echo)");
});

Deno.test("a missing proxy is created on first use, as AddProxyNode does", () => {
  const { scene, logic } = load();
  scene.write({
    op: "put", id: "seqG",
    node: { type: "sequence", id: "seqG", name: "G", items: [{ index: "1", node: { type: "transform", toParent: [1, 0, 0, 7, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } }] },
  });
  logic.addSynchronizedSequenceNode(ID.browser, "seqG");
  logic.setSelectedItemNumber(ID.browser, 2);
  const entry = (scene.nodes.get(ID.browser) as SequenceBrowserNode).sequences[2];
  assertEquals(entry.proxy, "seqG.proxy");
  const proxy = scene.nodes.get("seqG.proxy")!;
  assertEquals([proxy.type, proxy.name, (proxy.toParent as number[])[3]], ["transform", "G", 7]);
  scene.write({ op: "put", id: "seqH", node: { type: "sequence", id: "seqH", indexUnit: "ms", items: [] } });
  assertThrows(() => logic.addSynchronizedSequenceNode(ID.browser, "seqH"), Error, "not compatible");
});

// ── playback ─────────────────────────────────────────────────────────────────

Deno.test("playback clock: the average rate is the requested fps at any polling rate", () => {
  for (const hz of [50, 60, 144, 7]) {
    const clock = { phase: 0 };
    let ours = 0;
    let slicer = 0;
    let last = 0;                       // Slicer before #9403: floor(elapsed*fps + 0.5), clock restarted on advance
    for (let k = 1; k <= hz * 100; k++) {
      ours += playbackIncrement(clock, 1 / hz, 10);
      const inc = Math.floor((k / hz - last) * 10 + 0.5);
      if (inc > 0) { slicer += inc; last = k / hz; }
    }
    assert(Math.abs(ours - 1000) <= 1, `${hz} Hz: ${ours} items in 100 s at 10 fps`);
    if (hz === 50) assert(slicer > 1500, `the arithmetic Slicer had before #9403 plays ${slicer} items at 50 Hz`);
  }
});

Deno.test("tick: plays what this place started, wraps when looped, stops and rewinds when not", () => {
  const { scene, logic } = load();
  const selected = () => (scene.nodes.get(ID.browser) as SequenceBrowserNode).selectedItemNumber;
  logic.setPlaybackActive(ID.browser, true);
  assertEquals(logic.tick(0), false, "the first tick only starts the clock");
  assertEquals(logic.tick(0.05), false, "half an item: nothing yet");
  assertEquals(logic.tick(0.1), true);
  assertEquals(selected(), 1);
  logic.tick(0.65);                                   // 5.5 more items due: 5 now, the half carried
  assertEquals(selected(), 1, "wrapped once around five items");
  logic.tick(0.72);                                   // 0.7 more: with the carried half, one item
  assertEquals(selected(), 2, "the carried half was not lost");
  assertEquals((scene.nodes.get(ID.proxyT)!.toParent as number[])[3], 10, "proxies followed");

  scene.write({ op: "patch", id: ID.browser, path: "#/playbackLooped", value: false });
  logic.tick(1.2);
  assertEquals([selected(), (scene.nodes.get(ID.browser) as SequenceBrowserNode).playbackActive], [0, false]);
  assertEquals(logic.tick(5), false, "stopped");

  const follower = load();
  follower.scene.applyRemote({ op: "patch", id: ID.browser, path: "#/playbackActive", value: true, origin: "peer", v: 3 });
  follower.logic.tick(0); follower.logic.tick(10);
  assertEquals((follower.scene.nodes.get(ID.browser) as SequenceBrowserNode).selectedItemNumber, 0, "a peer's playback is the peer's to drive");
});

Deno.test("tick without item skipping shows every item and catches up", () => {
  const { scene, logic } = load();
  scene.write({ op: "patch", id: ID.browser, path: "#/playbackItemSkippingEnabled", value: false });
  const seen: number[] = [];
  scene.subscribe((c) => { if (c.id === ID.browser) seen.push((c.node as SequenceBrowserNode).selectedItemNumber!); });
  logic.setPlaybackActive(ID.browser, true);
  logic.tick(0);
  logic.tick(0.35);                                   // 3.5 items due, one shown
  logic.tick(0.36); logic.tick(0.37); logic.tick(0.38);
  assertEquals(seen.filter((v, i) => i === 0 || v !== seen[i - 1]), [0, 1, 2, 3], "no item skipped; the backlog drains");
});

Deno.test("attaching the logic declares interest in the two node types, dispose withdraws it", () => {
  const scene = new LiveScene("http://x/mrson/", []);
  const logic = new SequencesLogic(scene);
  assertEquals(scene.subscribedTypes(), ["sequence", "sequenceBrowser"]);
  logic.dispose();
  assertEquals(scene.subscribedTypes(), []);
});

Deno.test("one driver: this place yields playback when a peer advances the same browser", () => {
  const { scene, logic } = load();
  logic.setPlaybackActive(ID.browser, true);
  logic.tick(0); logic.tick(0.1);
  assert(logic.isDriving(ID.browser));
  scene.applyRemote({ op: "patch", id: ID.browser, path: "#/selectedItemNumber", value: 3, origin: "slicer", v: 50 });
  assert(!logic.isDriving(ID.browser), "the peer is driving");
  assertEquals(logic.tick(5), false);
  assertEquals((scene.nodes.get(ID.browser) as SequenceBrowserNode).selectedItemNumber, 3, "and this place follows");
});
