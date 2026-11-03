// T3: paint reaches the display while the hand is still moving, not on mouse-up.
//
// Before this, both views updated only when the labelmap was STORED: the stroke was re-encoded to a
// content-addressed zarr, the scene node patched, and the display re-fetched and re-uploaded the
// whole volume to re-bake it. That ran on a 120 ms throttle, and for the 3D field it effectively
// meant mouse-up. The brush now hands the display the box it touched (logic/paint-bus.ts) the moment
// it touches it, and the display coalesces: 2D every frame, 3D whenever the GPU has caught up.
//
// Observed through the session record (logic/telemetry.ts), because bake counts and latencies are
// only visible from inside the page. Needs static server + Chrome.
import { assert } from "../mrson/assert.ts";
import { CDP } from "./cdp.ts";
import { waitReady } from "./ready.ts";

const BASE = Deno.env.get("SL_PAGE_BASE") ?? "http://localhost:8130/";
let chrome = false;
try { await CDP.targets(); chrome = true; } catch { /* no browser */ }
const STANDALONE = `${BASE}slicer-app.html?ws=ws://127.0.0.1:1/&gui=ws://127.0.0.1:1/&http=http://127.0.0.1:1/mrson/`;

interface Report {
  counts: Record<string, number>;
  durations: Record<string, { n: number; p50: number; p90: number; max: number }>;
  totals: Record<string, number>;
}

Deno.test({ name: "paint: 2D and 3D both update mid-drag, before the button is released", ignore: !chrome, sanitizeResources: false, sanitizeOps: false, async fn() {
  const cdp = await CDP.openTab(STANDALONE);
  try {
    await waitReady(cdp, 60000);
    const img = await cdp.eval<string>(`await window.__loadSample("MRHead"); return window.__volumeList()[0].imageId;`);
    const seg = await cdp.eval<{ segId: string }>(`return await window.__createSegmentation(${JSON.stringify(img)});`);
    await cdp.eval<void>(`window.__setSegTool(${JSON.stringify(seg.segId)}, "paint", { diameterMm: 12, segment: 1 }); await window.__slicerlive.idle();`);
    // A fresh record, so the counts below are this drag's and nothing else's.
    await cdp.eval<string>(`return window.__telemetryReset({ seriesInstanceUID: "1.2.3.4", subjectId: "harness" });`);

    const red = await cdp.evalJson<{ x: number; y: number; w: number; h: number }>(`(() => { const c = document.querySelector('.lv-cell[data-cell="Red"]'); const r = c.getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height}; })()`);
    const cy = red.y + red.h * 0.5;
    const x0 = red.x + red.w * 0.3, x1 = red.x + red.w * 0.7;

    // Drag with the button HELD DOWN the whole time, reading the record before letting go.
    await cdp.mouse("mouseMoved", x0, cy, { button: "none", buttons: 0 });
    await cdp.mouse("mousePressed", x0, cy, { button: "left", buttons: 1 });
    for (let i = 1; i <= 12; i++) {
      await cdp.mouse("mouseMoved", x0 + (x1 - x0) * (i / 12), cy, { button: "left", buttons: 1 });
      await new Promise((r) => setTimeout(r, 25));
    }
    const mid = await cdp.evalJson<Report>(`window.__telemetry()`);
    console.log(`  mid-drag: ${mid.counts["paint.stroke"] ?? 0} strokes, ${mid.counts["seg.2d.bake"] ?? 0} 2D bakes, ${mid.counts["seg.3d.bake"] ?? 0} 3D bakes, ${mid.counts["paint.commit"] ?? 0} commits`);

    assert((mid.counts["paint.stroke"] ?? 0) > 1, `the drag produced strokes (${mid.counts["paint.stroke"] ?? 0})`);
    assert((mid.counts["seg.2d.bake"] ?? 0) > 1, `the 2D overlay re-baked during the drag (${mid.counts["seg.2d.bake"] ?? 0})`);
    // THE POINT OF THIS TEST: the 3D field is current before mouse-up.
    assert((mid.counts["seg.3d.bake"] ?? 0) > 0, `the 3D field re-baked DURING the drag (${mid.counts["seg.3d.bake"] ?? 0})`);

    // Every move was collected, not sampled: the 60 ms send gate used to throw away where the hand
    // had been, and the display is meant to coalesce instead of the input being thinned.
    assert((mid.counts["paint.stroke"] ?? 0) >= 10, `every move was painted, not one in five (${mid.counts["paint.stroke"] ?? 0} of 12)`);
    // And the display is not waiting on storage: the uploads that fed it outnumber the commits.
    const uploads = mid.counts["seg.upload.region"] ?? 0;
    const commits = mid.counts["paint.commit"] ?? 0;
    assert(uploads > commits, `the display ran ahead of the bookkeeping (${uploads} uploads vs ${commits} commits)`);

    await cdp.mouse("mouseReleased", x1, cy, { button: "left", buttons: 0 });
    await cdp.eval<void>(`await new Promise(r=>setTimeout(r,400)); await window.__slicerlive.idle();`);

    const end = await cdp.evalJson<Report>(`window.__telemetry()`);
    const lat = end.durations["seg.2d.latency"];
    const bake2 = end.durations["seg.2d.bake"];
    const bake3 = end.durations["seg.3d.bake"];
    // CPU-side, both of them: the compute completes asynchronously, so these say the paint made the
    // frame it should have, not when the pixels lit up.
    console.log(`  2D: stroke -> bake submitted p50 ${lat.p50.toFixed(1)} ms / p90 ${lat.p90.toFixed(1)} ms; encode p50 ${bake2.p50.toFixed(2)} ms`);
    console.log(`  3D: ${bake3.n} bakes, encode p50 ${bake3.p50.toFixed(2)} ms`);
    // One displayed frame is ~17 ms; the 2D path is meant to cost a frame, not a round trip through
    // storage. Generous here because CI machines are not interactive machines.
    assert(lat.p90 < 100, `2D paint is baked within a frame or two of arriving (p90 ${lat.p90.toFixed(1)} ms)`);

    // The record has to carry what a real session would need to be publishable.
    const gaps = await cdp.evalJson<string[]>(`window.__telemetryGaps()`);
    console.log(`  record gaps: ${gaps.length ? gaps.join(", ") : "(none)"}`);
    assert(!gaps.includes("series being annotated"), "the subject was recorded");
    assert(!gaps.includes("no editing was recorded"), "the editing was recorded");
    assert((end.totals["paint.voxels.net"] ?? 0) > 0, `the record knows how much was painted (${end.totals["paint.voxels.net"] ?? 0})`);
  } finally { await cdp.closeTab(); }
} });
