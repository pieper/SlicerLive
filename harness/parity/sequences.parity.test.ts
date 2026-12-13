// T4: Sequences survive the round trip between a LiveScene and a running 3D Slicer, in both directions.
//
// A LiveScene with SequencesLogic is connected to Slicer by the real LiveSync over the mrson live
// WebSocket. Every step changes something on one side and reads it back on the OTHER side through an
// independent channel (Slicer's own MRML API over MCP), never through the sync that is under test.
//
//   1. sequences, proxies and a browser created in SlicerLive exist in Slicer with the same content
//   2. what Slicer sends back for them is what was sent (the documents round-trip)
//   3. a scrub in SlicerLive moves Slicer's browser; Slicer's own logic derives the same proxies
//   4. a scrub in Slicer moves SlicerLive's browser and proxies
//   5. an item added or changed on either side appears on the other, in sorted position
//   6. browser and per-sequence properties cross in both directions
//   7. a sequence and browser created in Slicer (with the proxy Slicer makes) arrive in SlicerLive
//   8. playback started in SlicerLive and playback started in Slicer both end with the two in step
//
// Needs a ModuleServer:  deno run -A ModuleServer/launch.ts     (ws :2132, MCP :2126)
// Then:                  deno run -A test/run.ts --parity
// Self-ignores when no Slicer answers. It closes the Slicer scene before it starts.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { executePython, pyJson, slicerAvailable } from "../slicer.ts";
import { type DisplayableManager, LiveScene } from "../../render/livescene.ts";
import { LiveSync } from "../../render/livesync.ts";
import { WsTransport } from "../../render/transport.ts";
import type { MrsonNode } from "../../render/mrson.ts";
import { type SequenceBrowserNode, type SequenceNode, SequencesLogic } from "../../logic/sequences.ts";

const WS = Deno.env.get("SL_WS") ?? "ws://localhost:2132/";
const available = await slicerAvailable();

const translate = (x: number) => [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const fiducials = (...p: number[][]) => p.map((position, i) => ({ label: `P${i + 1}`, position, selected: true }));
const T_INDEX = ["0", "0.5", "1", "1.5", "2"];
const F_POINTS: Record<string, number[][]> = { "0": [[1, 2, 3]], "1": [[4, 5, 6], [7, 8, 9]] };

// Slicer's view of everything sequence-related, read with its own API.
const PY = `
import slicer, json, vtk
def _mat(n):
  m = vtk.vtkMatrix4x4(); n.GetMatrixTransformToParent(m)
  return [m.GetElement(r, c) for r in range(4) for c in range(4)]
def _pts(n):
  out = []
  for i in range(n.GetNumberOfControlPoints()):
    p = [0.0, 0.0, 0.0]; n.GetNthControlPointPositionWorld(i, p); out.append(p)
  return out
def _content(n):
  if n is None: return None
  return {'toParent': _mat(n)} if n.IsA('vtkMRMLTransformNode') else {'points': _pts(n)}
def _seq(name):
  s = slicer.mrmlScene.GetFirstNodeByName(name)
  if s is None or not s.IsA('vtkMRMLSequenceNode'): return None
  return {'id': s.GetID(), 'indexName': s.GetIndexName(), 'indexUnit': s.GetIndexUnit(),
          'numeric': s.GetIndexType() == s.NumericIndex,
          'items': [{'index': s.GetNthIndexValue(i), **_content(s.GetNthDataNode(i))} for i in range(s.GetNumberOfDataNodes())]}
_MODES = ['createFromPrevious', 'createFromDefault', 'setToDefault', 'ignore', 'displayHidden']
def _browser(name):
  b = slicer.mrmlScene.GetFirstNodeByName(name)
  if b is None or not b.IsA('vtkMRMLSequenceBrowserNode'): return None
  c = vtk.vtkCollection(); b.GetSynchronizedSequenceNodes(c, True)
  seqs = []
  for i in range(c.GetNumberOfItems()):
    s = c.GetItemAsObject(i); p = b.GetProxyNode(s)
    seqs.append({'sequence': s.GetID(), 'proxy': p.GetID() if p else None, 'proxyContent': _content(p),
                 'saveChanges': bool(b.GetSaveChanges(s)), 'playback': bool(b.GetPlayback(s)),
                 'missingItemMode': _MODES[b.GetMissingItemMode(s)]})
  return {'id': b.GetID(), 'selected': b.GetSelectedItemNumber(), 'playbackActive': bool(b.GetPlaybackActive()),
          'fps': b.GetPlaybackRateFps(), 'looped': bool(b.GetPlaybackLooped()), 'sequences': seqs}
`;
type SlicerSeq = { id: string; indexName: string; indexUnit: string; numeric: boolean; items: { index: string; toParent?: number[]; points?: number[][] }[] };
type SlicerSync = { sequence: string; proxy: string | null; proxyContent: { toParent?: number[]; points?: number[][] } | null; saveChanges: boolean; playback: boolean; missingItemMode: string };
type SlicerBrowser = { id: string; selected: number; playbackActive: boolean; fps: number; looped: boolean; sequences: SlicerSync[] };
const slicerSeq = (name: string) => pyJson<SlicerSeq | null>(`_seq(${JSON.stringify(name)})`, PY);
const slicerBrowser = (name: string) => pyJson<SlicerBrowser | null>(`_browser(${JSON.stringify(name)})`, PY);
const py = (code: string) => executePython(PY + "\n" + code + "\n__result = 'ok'");

/** Poll `probe` until `ok(value)`; fails with the last value seen. No fixed sleeps. */
async function until<T>(what: string, probe: () => T | Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const t0 = performance.now();
  let v = await probe();
  while (!ok(v)) {
    if (performance.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(v)?.slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 20));
    v = await probe();
  }
  return v;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

class Sink implements DisplayableManager {           // stands in for the transform and markup managers
  interestedTypes = ["transform", "markup"];
}

Deno.test({
  name: "parity: sequences round-trip both directions (LiveScene + SequencesLogic <-> 3D Slicer)",
  ignore: !available,
  sanitizeResources: false, sanitizeOps: false,
  async fn(t) {
    await py("slicer.mrmlScene.Clear(0)");
    const scene = new LiveScene("http://localhost:2131/mrson/", [new Sink()]);
    const logic = new SequencesLogic(scene);
    const sync = new LiveSync(scene, new WsTransport(WS));
    let originated = 0;
    scene.subscribe((c) => { if (c.op) originated++; });
    await sync.connect();

    const byName = (name: string, type: string) => [...scene.nodes.values()].find((n) => n.name === name && n.type === type);
    /** The node once Slicer has given it a real MRML id (the provisional id is aliased away). */
    const real = (name: string, type: string) =>
      until(`${name} to get its MRML id`, () => byName(name, type), (n) => !!n && n.id.startsWith("vtkMRML")) as Promise<MrsonNode>;
    const points = (n: MrsonNode | undefined) => ((n?.controlPoints ?? []) as { position: number[] }[]).map((c) => c.position);
    const browser = (id: string) => scene.nodes.get(id) as SequenceBrowserNode;
    let T: MrsonNode, F: MrsonNode, PT: MrsonNode, PF: MrsonNode, B: MrsonNode;

    // transform + fiducial nodes in Slicer (a cleared scene keeps its three slice transforms)
    const COUNT = "len(slicer.util.getNodesByClass('vtkMRMLLinearTransformNode')) + len(slicer.util.getNodesByClass('vtkMRMLMarkupsFiducialNode'))";
    const baseline = await pyJson<number>(COUNT, PY);

    await t.step("1. created in SlicerLive -> exists in Slicer with the same content", async () => {
      scene.write({ op: "put", id: "c:T", node: { type: "sequence", id: "c:T", name: "LiveT", indexName: "time", indexUnit: "s", indexType: "numeric",
        items: T_INDEX.map((index) => ({ index, node: { type: "transform", transformType: "linear", toParent: translate(10 * Number(index)) } })) } });
      scene.write({ op: "put", id: "c:F", node: { type: "sequence", id: "c:F", name: "LiveF", indexName: "time", indexUnit: "s", indexType: "numeric",
        items: Object.entries(F_POINTS).map(([index, p]) => ({ index, node: { type: "markup", markupType: "fiducial", controlPoints: fiducials(...p), locked: false } })) } });
      scene.write({ op: "put", id: "c:PT", node: { type: "transform", id: "c:PT", name: "LiveProxyT", transformType: "linear", toParent: translate(0) } });
      scene.write({ op: "put", id: "c:PF", node: { type: "markup", id: "c:PF", name: "LiveProxyF", markupType: "fiducial", controlPoints: [] } });
      [T, F, PT, PF] = await Promise.all([real("LiveT", "sequence"), real("LiveF", "sequence"), real("LiveProxyT", "transform"), real("LiveProxyF", "markup")]);
      scene.write({ op: "put", id: "c:B", node: { type: "sequenceBrowser", id: "c:B", name: "LiveBrowser", selectedItemNumber: 0, playbackRateFps: 10, playbackLooped: true,
        sequences: [{ sequence: T.id, proxy: PT.id }, { sequence: F.id, proxy: PF.id }] } });
      B = await real("LiveBrowser", "sequenceBrowser");

      const st = await until("Slicer to hold LiveT", () => slicerSeq("LiveT"), (s) => s?.items.length === 5);
      assertEquals([st!.indexName, st!.indexUnit, st!.numeric], ["time", "s", true]);
      assertEquals(st!.items.map((i) => [i.index, i.toParent]), T_INDEX.map((i) => [i, translate(10 * Number(i))]));
      const sf = await slicerSeq("LiveF");
      assertEquals(sf!.items.map((i) => [i.index, i.points]), Object.entries(F_POINTS));
      const sb = await until("Slicer's browser to have both sequences", () => slicerBrowser("LiveBrowser"), (b) => b?.sequences.length === 2);
      assertEquals(sb!.sequences.map((s) => [s.sequence, s.proxy]), [[T.id, PT.id], [F.id, PF.id]], "master first, and OUR proxies (Slicer made none)");
      assertEquals(await pyJson<number>(COUNT, PY), baseline + 2, "exactly our two proxy nodes were added in Slicer");
    });

    await t.step("2. what Slicer sends back is what was sent", async () => {
      const back = await until("Slicer's own serialization of LiveT", () => scene.nodes.get(T.id) as SequenceNode,
        (n) => n?.source?.mrmlClass === "vtkMRMLSequenceNode" && n.items?.length === 5);
      assertEquals(back.items.map((i) => [i.index, i.node.type, i.node.toParent]), T_INDEX.map((i) => [i, "transform", translate(10 * Number(i))]));
      assertEquals([back.indexName, back.indexUnit, back.indexType, back.numericIndexValueTolerance], ["time", "s", "numeric", 0.001]);
      const f = await until("Slicer's serialization of LiveF", () => scene.nodes.get(F.id) as SequenceNode, (n) => n?.source?.mrmlClass === "vtkMRMLSequenceNode");
      assertEquals(f.items.map((i) => [i.index, points(i.node as MrsonNode)]), Object.entries(F_POINTS));
      assertEquals(f.items[1].node.controlPoints, fiducials(...F_POINTS["1"]), "labels and selection too");
      const b = await until("Slicer's serialization of the browser", () => browser(B.id), (n) => n?.source?.mrmlClass === "vtkMRMLSequenceBrowserNode" && n.sequences?.length === 2);
      assertEquals(b.sequences.map((s) => [s.sequence, s.proxy, s.playback, s.saveChanges, s.missingItemMode]),
        [[T.id, PT.id, true, false, "createFromPrevious"], [F.id, PF.id, true, false, "createFromPrevious"]]);
    });

    await t.step("3. scrub in SlicerLive -> Slicer's browser moves and Slicer derives the same proxies", async () => {
      for (const item of [3, 1, 4, 2]) {
        logic.setSelectedItemNumber(B.id, item);
        const sb = await until(`Slicer to select item ${item}`, () => slicerBrowser("LiveBrowser"), (b) => b?.selected === item);
        const expectF = F_POINTS[item >= 2 ? "1" : "0"];             // createFromPrevious
        assertEquals(sb!.sequences[0].proxyContent!.toParent, translate(10 * Number(T_INDEX[item])), "Slicer's T proxy");
        assertEquals(sb!.sequences[1].proxyContent!.points, expectF, "Slicer's F proxy");
        await until("SlicerLive's proxies to agree", () => [scene.nodes.get(PT.id)!.toParent, points(scene.nodes.get(PF.id))],
          (v) => same(v, [translate(10 * Number(T_INDEX[item])), expectF]));
      }
    });

    await t.step("4. scrub in Slicer -> SlicerLive's browser and proxies move", async () => {
      for (const item of [0, 4, 1]) {
        await py(`slicer.mrmlScene.GetFirstNodeByName('LiveBrowser').SetSelectedItemNumber(${item})`);
        await until(`SlicerLive to select item ${item}`, () => browser(B.id).selectedItemNumber, (v) => v === item);
        await until("SlicerLive's proxies to follow", () => [scene.nodes.get(PT.id)!.toParent, points(scene.nodes.get(PF.id))],
          (v) => same(v, [translate(10 * Number(T_INDEX[item])), F_POINTS[item >= 2 ? "1" : "0"]]));
      }
    });

    await t.step("5. items added and changed on either side appear on the other", async () => {
      await py(`
s = slicer.mrmlScene.GetFirstNodeByName('LiveT')
n = slicer.vtkMRMLLinearTransformNode(); m = vtk.vtkMatrix4x4(); m.SetElement(0, 3, 2.5); n.SetMatrixTransformToParent(m)
s.SetDataNodeAtValue(n, '0.25')`);
      const t1 = await until("SlicerLive to see the item Slicer inserted", () => scene.nodes.get(T.id) as SequenceNode, (n) => n.items.length === 6);
      assertEquals(t1.items.map((i) => i.index), ["0", "0.25", "0.5", "1", "1.5", "2"]);
      assertEquals(t1.items[1].node.toParent, translate(2.5));

      logic.setDataNodeAtValue(T.id, { type: "transform", toParent: translate(99) }, "2");       // change an item
      logic.setDataNodeAtValue(T.id, { type: "transform", toParent: translate(12.5) }, "1.25");  // insert one
      const st = await until("Slicer to see SlicerLive's edit and insert", () => slicerSeq("LiveT"), (s) => s?.items.length === 7 && s.items[6].toParent![3] === 99);
      assertEquals(st!.items.map((i) => [i.index, i.toParent![3]]), [["0", 0], ["0.25", 2.5], ["0.5", 5], ["1", 10], ["1.25", 12.5], ["1.5", 15], ["2", 99]]);

      const more = [...F_POINTS["1"], [10, 11, 12]];
      scene.write({ op: "patch", id: F.id, path: "#/items/1/node/controlPoints", value: fiducials(...more) });   // one field of one item
      const sf = await until("Slicer to see the markup item change", () => slicerSeq("LiveF"), (s) => s?.items[1].points?.length === 3);
      assertEquals(sf!.items.map((i) => i.points), [F_POINTS["0"], more]);
    });

    await t.step("6. browser and per-sequence properties cross both ways", async () => {
      scene.write({ op: "patch", id: B.id, path: "#/playbackRateFps", value: 25 });
      scene.write({ op: "patch", id: B.id, path: "#/playbackLooped", value: false });
      scene.write({ op: "patch", id: B.id, path: "#/sequences/1/missingItemMode", value: "setToDefault" });
      const sb = await until("Slicer to take the properties", () => slicerBrowser("LiveBrowser"), (b) => b?.fps === 25 && b.looped === false && b.sequences[1].missingItemMode === "setToDefault");
      assertEquals(sb!.sequences[0].missingItemMode, "createFromPrevious", "only the entry that was patched");

      await py(`
b = slicer.mrmlScene.GetFirstNodeByName('LiveBrowser'); f = slicer.mrmlScene.GetFirstNodeByName('LiveF')
b.SetSaveChanges(f, True); b.SetPlaybackLooped(True); b.SetMissingItemMode(f, b.MissingItemCreateFromPrevious)`);
      await until("SlicerLive to take Slicer's properties", () => browser(B.id), (b) => b.sequences[1].saveChanges === true && b.playbackLooped === true && b.sequences[1].missingItemMode === "createFromPrevious");
      await py(`b = slicer.mrmlScene.GetFirstNodeByName('LiveBrowser'); b.SetSaveChanges(slicer.mrmlScene.GetFirstNodeByName('LiveF'), False)`);
      await until("saveChanges off again", () => browser(B.id).sequences[1].saveChanges, (v) => v === false);
    });

    await t.step("7. created in Slicer -> arrives in SlicerLive, and SlicerLive adds nothing of its own", async () => {
      const before = originated;
      await py(`
g = slicer.mrmlScene.AddNewNodeByClass('vtkMRMLSequenceNode', 'SlicerG')
g.SetIndexName('phase'); g.SetIndexUnit('%'); g.SetIndexType(g.NumericIndex)
for iv in ('0', '50', '100'):
  n = slicer.vtkMRMLLinearTransformNode(); m = vtk.vtkMatrix4x4(); m.SetElement(1, 3, float(iv)); n.SetMatrixTransformToParent(m)
  g.SetDataNodeAtValue(n, iv)
b = slicer.mrmlScene.AddNewNodeByClass('vtkMRMLSequenceBrowserNode', 'SlicerBrowser')
b.SetAndObserveMasterSequenceNodeID(g.GetID())
b.SetSelectedItemNumber(1)
slicer.modules.sequences.logic().UpdateProxyNodesFromSequences(b)`);
      const g = await until("SlicerG in SlicerLive", () => byName("SlicerG", "sequence") as SequenceNode | undefined, (n) => n?.items?.length === 3) as SequenceNode;
      assertEquals([g.indexName, g.indexUnit, g.items.map((i) => [i.index, (i.node.toParent as number[])[7]])], ["phase", "%", [["0", 0], ["50", 50], ["100", 100]]]);
      const sb = await slicerBrowser("SlicerBrowser");
      const b2 = await until("SlicerBrowser in SlicerLive with its proxy", () => byName("SlicerBrowser", "sequenceBrowser") as SequenceBrowserNode | undefined,
        (n) => n?.selectedItemNumber === 1 && !!n.sequences?.[0]?.proxy) as SequenceBrowserNode;
      assertEquals([b2.sequences[0].sequence, b2.sequences[0].proxy], [g.id, sb!.sequences[0].proxy], "the proxy Slicer created");
      const proxy = await until("that proxy's content", () => scene.nodes.get(b2.sequences[0].proxy!), (n) => (n?.toParent as number[] | undefined)?.[7] === 50);
      assertEquals(proxy!.type, "transform");
      assertEquals(originated, before, "SlicerLive followed; it derived and created nothing for a browser it did not change");

      logic.setSelectedItemNumber(b2.id, 2);                           // and now it is ours to scrub
      const after = await until("Slicer to follow a scrub of its own browser", () => slicerBrowser("SlicerBrowser"), (b) => b?.selected === 2);
      assertEquals(after!.sequences[0].proxyContent!.toParent![7], 100);
    });

    await t.step("8. playback from either side ends with both in step", async () => {
      await py(`b = slicer.mrmlScene.GetFirstNodeByName('LiveBrowser'); b.SetPlaybackRateFps(20); b.SetSelectedItemNumber(0)`);
      await until("rate and rewind in SlicerLive", () => browser(B.id), (b) => b.playbackRateFps === 20 && b.selectedItemNumber === 0);
      const settle = async (who: string) => {
        const sb = await until(`${who}: Slicer stopped`, () => slicerBrowser("LiveBrowser"), (b) => b?.playbackActive === false);
        await until(`${who}: SlicerLive stopped on Slicer's item`, () => [browser(B.id).playbackActive, browser(B.id).selectedItemNumber], (v) => same(v, [false, sb!.selected]));
        const item = sb!.selected;
        const live = (scene.nodes.get(T.id) as SequenceNode).items[item];
        assertEquals(sb!.sequences[0].proxyContent!.toParent, live.node.toParent, `${who}: Slicer's proxy shows item ${item}`);
        await until(`${who}: SlicerLive's proxy shows item ${item}`, () => scene.nodes.get(PT.id)!.toParent, (v) => same(v, live.node.toParent));
      };
      const seen = new Set<number>();
      const off = scene.subscribe((c) => { if (c.id === B.id && c.node) seen.add((c.node as SequenceBrowserNode).selectedItemNumber!); });

      logic.setPlaybackActive(B.id, true);                              // started here
      await until("playback to move through several items", () => { logic.tick(performance.now() / 1000); return seen.size; }, (n) => n >= 4);
      assert((await slicerBrowser("LiveBrowser"))!.playbackActive, "Slicer shows it playing");
      logic.setPlaybackActive(B.id, false);
      await settle("started in SlicerLive");

      seen.clear();
      await py(`slicer.mrmlScene.GetFirstNodeByName('LiveBrowser').SetPlaybackActive(True)`);   // started in Slicer
      await until("Slicer's playback to reach SlicerLive", () => { logic.tick(performance.now() / 1000); return seen.size; }, (n) => n >= 4);
      assert(!logic.isDriving(B.id), "SlicerLive follows, it does not drive a playback Slicer started");
      await py(`slicer.mrmlScene.GetFirstNodeByName('LiveBrowser').SetPlaybackActive(False)`);
      await settle("started in Slicer");
      off();
    });

    sync.close();
    logic.dispose();
  },
});
