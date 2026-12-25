// T3: the Sequences panel in the SlicerLive app. Standalone (no Slicer): add the example sequence, scrub,
// step and play, and check that the proxy nodes in the scene, the markups the app lists, and the panel all
// follow. Numbers, not screenshots. Needs the demos served (SL_PAGE_BASE) and Chrome on :9222.
//
// With a ModuleServer running, open slicer-app.html without the ?ws= override to drive Slicer's own
// sequence browser from the same panel; that path is covered by harness/parity/sequences.parity.test.ts.
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { CDP } from "./cdp.ts";
import { waitReady } from "./ready.ts";

const BASE = Deno.env.get("SL_PAGE_BASE") ?? "http://localhost:8130/";
let chrome = false;
try { await CDP.targets(); chrome = true; } catch { /* no browser */ }
const STANDALONE = `${BASE}slicer-app.html?ws=ws://127.0.0.1:1/&gui=ws://127.0.0.1:1/&http=http://127.0.0.1:1/mrson/`;

interface Info { id: string; items: number; selected: number; indexValue: string | null; playing: boolean; driving: boolean; fps: number; sequences: { name: string; items: number; proxy: string | null; proxyName: string | null }[] }
const ring = (k: number) => [0, 1, 2].map((j) => { const a = (2 * Math.PI * k) / 24 + (2 * Math.PI * j) / 3; return [40 * Math.cos(a), 40 * Math.sin(a), 10 * j]; });

Deno.test({ name: "sequences panel: example sequence scrubs, steps and plays; proxies and views follow", ignore: !chrome, sanitizeResources: false, sanitizeOps: false, async fn() {
  const cdp = await CDP.openTab(STANDALONE);
  try {
    await waitReady(cdp, 60000);
    const info = () => cdp.evalJson<Info>(`window.__sequenceBrowsers()[0]`);
    const proxy = (id: string) => cdp.evalJson<{ toParent?: number[]; controlPoints?: { position: number[] }[] }>(`window.__live.nodes.get(${JSON.stringify(id)})`);
    assertEquals(await cdp.evalJson<number>(`window.__sequenceBrowsers().length`), 0, "an empty scene has no browser");

    const id = await cdp.eval<string>(`const id = window.__addExampleSequence(); await window.__slicerlive.idle(); return id;`);
    const b0 = await info();
    assertEquals([b0.items, b0.selected, b0.indexValue, b0.playing], [24, 0, "0", false]);
    assertEquals(b0.sequences.map((s) => [s.name, s.items, s.proxyName]), [["Ring points", 24, "Ring points"], ["Lift", 6, "Lift"]]);
    const [pointsProxy, liftProxy] = b0.sequences.map((s) => s.proxy!);

    // scrub: one op on the browser; the fiducial proxy shows item 6, the sparser transform holds its item at 200 ms
    const frames0 = await cdp.evalJson<number>(`window.__slicerlive.frameCount`);
    await cdp.eval<void>(`window.__selectSequenceItem(${JSON.stringify(id)}, 6); await window.__slicerlive.idle();`);
    assertEquals((await info()).indexValue, "300");
    const p6 = (await proxy(pointsProxy)).controlPoints!.map((c) => c.position);
    ring(6).forEach((want, j) => want.forEach((v, a) => assertAlmostEquals(p6[j][a], v, 1e-9, `point ${j} axis ${a}`)));
    assertEquals((await proxy(liftProxy)).toParent![11], 5, "transform proxy holds the previous item (4 of 24 -> lift 5 mm)");
    const listed = await cdp.evalJson<{ id: string; points: number }[]>(`window.__markups()`);
    assertEquals(listed.filter((m) => m.id === pointsProxy).map((m) => m.points), [3], "the app's markups list shows the proxy");
    assert(await cdp.evalJson<number>(`window.__slicerlive.frameCount`) > frames0, "the views redrew");

    // the panel itself: slider and label follow the scene, and the slider drives it
    await cdp.eval<void>(`const sel = document.querySelector("select.sl-module-select"); sel.value = "sequences"; sel.dispatchEvent(new Event("change"));`);
    await cdp.waitFor(`!!document.querySelector(".sl-seq-slider")`, 10000);
    {
      assertEquals(await cdp.evalJson<string>(`document.querySelector(".sl-seq-slider").value`), "6");
      assert((await cdp.evalJson<string>(`document.querySelector(".sl-seq-index").textContent`)).includes("time = 300 ms"), "index label");
      await cdp.eval<void>(`const s = document.querySelector(".sl-seq-slider"); s.value = "12"; s.dispatchEvent(new Event("input", { bubbles: true })); await window.__slicerlive.idle();`);
      assertEquals((await info()).selected, 12, "slider input selects the item");
      await cdp.eval<void>(`document.querySelector(".sl-seq-next").click(); document.querySelector(".sl-seq-next").click(); document.querySelector(".sl-seq-prev").click();`);
      assertEquals((await info()).selected, 13, "step buttons");
    }

    // play: advances at the requested rate (12 fps), loops, and stops where the scene says
    await cdp.eval<void>(`window.__selectSequenceItem(${JSON.stringify(id)}, 0);`);
    const played = await cdp.eval<{ items: number; seconds: number; wraps: number }>(`
      const id = ${JSON.stringify(id)}; let n = 0, wraps = 0, last = 0;
      const off = window.__live.subscribe((c) => { if (c.id === id && c.node.selectedItemNumber !== last) { n++; if (c.node.selectedItemNumber < last) wraps++; last = c.node.selectedItemNumber; } });
      window.__playSequence(id, true);
      const t0 = performance.now(); let first = 0;
      while (n < 37) { await new Promise((r) => requestAnimationFrame(r)); if (n >= 1 && !first) first = performance.now(); if (performance.now() - t0 > 15000) break; }
      const seconds = (performance.now() - first) / 1000;
      window.__playSequence(id, false); off();
      return { items: n - 1, seconds, wraps };`);
    const rate = played.items / played.seconds;
    console.log(`  playback: ${played.items} items in ${played.seconds.toFixed(2)} s = ${rate.toFixed(2)} fps (requested 12), ${played.wraps} wrap(s)`);
    assert(Math.abs(rate - 12) < 1.2, `plays at the requested rate, got ${rate.toFixed(2)} fps`);
    assert(played.wraps >= 1, "looped past the last item");
    const end = await info();
    assertEquals([end.playing, end.driving], [false, false]);
    const pEnd = (await proxy(pointsProxy)).controlPoints!.map((c) => c.position);
    ring(end.selected).forEach((want, j) => assertAlmostEquals(pEnd[j][0], want[0], 1e-9, "proxy is on the item playback stopped at"));
  } finally { await cdp.closeTab(); }
} });
