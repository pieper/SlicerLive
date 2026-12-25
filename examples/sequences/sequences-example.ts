// Sequences in a LiveScene, end to end, with no renderer and no Slicer:
//
//   deno run -A examples/sequences/sequences-example.ts
//   deno run -A examples/sequences/sequences-example.ts --slicer      (also sync with a ModuleServer)
//
// It builds the same small 4D scene the app's Sequences panel offers ("Add example sequence"), then
// scrubs and plays it, printing each op that goes onto the scene's change feed. That feed is all a
// view, a recorder or a sync peer ever sees — which is the point: nothing downstream knows about
// sequences, it just sees the proxy nodes change.
import { LiveScene } from "../../render/livescene.ts";
import { LiveSync } from "../../render/livesync.ts";
import { WsTransport } from "../../render/transport.ts";
import { type SequenceBrowserNode, SequencesLogic } from "../../logic/sequences.ts";
import { exampleSequenceNodes } from "../../render/demos/sequences-panel.ts";

const scene = new LiveScene("http://localhost:2131/mrson/", []);
const logic = new SequencesLogic(scene);          // attach the feature: one line

// 1. the scene: two sequences, their proxy nodes, one browser — ordinary nodes, ordinary puts
const nodes = exampleSequenceNodes("ex:");
for (const node of nodes) scene.write({ op: "put", id: node.id, node });
const browserId = "ex:browser";
const [pointsProxy, liftProxy] = (scene.nodes.get(browserId) as SequenceBrowserNode).sequences.map((s) => s.proxy!);
const show = () => {
  const p = (scene.nodes.get(pointsProxy)!.controlPoints as { position: number[] }[])[0].position;
  const lift = (scene.nodes.get(liftProxy)!.toParent as number[])[11];
  return `P1 = (${p.map((v) => v.toFixed(1)).join(", ")})  lift = ${lift} mm`;
};
console.log(`scene: ${[...scene.nodes.values()].map((n) => `${n.type} "${n.name}"`).join(", ")}`);
console.log(`item 1 of ${logic.numberOfItems(browserId)}: ${show()}\n`);

// 2. a scrub is ONE op on the browser; the proxies follow as derived ops
const unsub = scene.subscribe((c) => {
  const op = c.op as { op: string; id: string; path?: string; role?: string } | undefined;
  if (op) console.log(`  op  ${op.op.padEnd(5)} ${op.id.padEnd(16)} ${(op.path ?? "").padEnd(22)} role=${op.role}`);
});
console.log("scrub to item 7 (time = 300 ms):");
logic.setSelectedItemNumber(browserId, 6);
console.log(`  -> ${show()}   (the transform sequence has no item at 300 ms: it holds 200 ms)\n`);
console.log("step forward one item:");
logic.selectNextItem(browserId);
console.log(`  -> ${show()}\n`);
unsub();

// 3. playback: the logic advances on a clock you supply (a frame loop in a page; a timer here)
console.log("play one second at 12 fps:");
logic.setSelectedItemNumber(browserId, 0);
logic.setPlaybackActive(browserId, true);
const seen: number[] = [];
const off = scene.subscribe((c) => { if (c.id === browserId) { const i = (c.node as SequenceBrowserNode).selectedItemNumber!; if (seen[seen.length - 1] !== i) seen.push(i); } });
const t0 = performance.now();
while (performance.now() - t0 < 1000) { logic.tick(performance.now() / 1000); await new Promise((r) => setTimeout(r, 5)); }
logic.setPlaybackActive(browserId, false);
off();
console.log(`  items shown: ${seen.join(" ")}\n  -> ${show()}`);

// 4. optional: the same scene, synchronized with 3D Slicer
if (Deno.args.includes("--slicer")) {
  const sync = new LiveSync(scene, new WsTransport(Deno.env.get("SL_WS") ?? "ws://localhost:2132/"));
  console.log("\nconnecting to the ModuleServer…");
  await sync.connect();
  // Nodes created before connecting are not replayed by LiveSync, so put them again now that a peer listens.
  for (const node of nodes) scene.write({ op: "put", id: node.id, node: scene.nodes.get(node.id)! });
  await new Promise((r) => setTimeout(r, 1500));
  const mine = [...scene.nodes.values()].filter((n) => n.type === "sequenceBrowser");
  console.log(`Slicer now has ${mine.map((n) => `"${n.name}" (${n.id})`).join(", ")}.`);
  console.log("Open Slicer's Sequences module: scrubbing there or here moves both. Ctrl-C to stop.");
  setInterval(() => logic.tick(performance.now() / 1000), 20);
} else {
  logic.dispose();
}
