// T1: the session record (logic/telemetry.ts).
//
// The point of these is that the record is written once, during work that cannot be repeated. Each
// test pins one property that would make a real session's record misleading if it broke.
import { assert, assertEquals } from "../mrson/assert.ts";
import { SessionTelemetry, setTelemetry, telemetry, telemetryGaps } from "./telemetry.ts";

/** A clock the test drives, so durations are exact instead of whatever the machine happened to do. */
function clock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1000;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

Deno.test("durations give exact percentiles, not an average that hides the stalls", () => {
  const c = clock();
  const t = new SessionTelemetry({ now: c.now, wall: () => 0 });
  // 98 fast frames and two 500 ms stalls: the mean says "fine", the tail says what the hand felt.
  for (let i = 0; i < 98; i++) t.time("seg.2d.bake", 2);
  t.time("seg.2d.bake", 500);
  t.time("seg.2d.bake", 500);
  const d = t.summary().durations["seg.2d.bake"];
  assertEquals(d.n, 100);
  assertEquals(d.p50, 2);
  assertEquals(d.max, 500);
  assertEquals(d.p99, 500, "a 2-in-100 stall rate is visible at p99");
  assert(d.mean < 20, `the mean hides it (${d.mean.toFixed(1)} ms)`);

  // Percentiles are nearest-rank, so a SINGLE outlier in 100 is below p99 by definition - which is
  // why `max` is reported too, rather than trusting the tail to catch a one-off freeze.
  const u = new SessionTelemetry({ now: c.now, wall: () => 0 });
  for (let i = 0; i < 99; i++) u.time("seg.2d.bake", 2);
  u.time("seg.2d.bake", 500);
  const one = u.summary().durations["seg.2d.bake"];
  assertEquals(one.p99, 2);
  assertEquals(one.max, 500, "max is what catches the one-off");
});

Deno.test("a stopwatch measures the work, not the time until the report", () => {
  const c = clock();
  const t = new SessionTelemetry({ now: c.now, wall: () => 0 });
  const done = t.start("paint.commit");
  c.advance(37);
  done({ chunks: 4 });
  c.advance(10000);                                   // the user went for coffee
  const d = t.summary().durations["paint.commit"];
  assertEquals(d.n, 1);
  assertEquals(d.max, 37);
});

Deno.test("working time excludes the breaks, and the longest break is reported", () => {
  const c = clock();
  const t = new SessionTelemetry({ now: c.now, wall: () => 0, idleGapMs: 1000 });
  t.mark("paint.stroke");
  c.advance(500); t.mark("paint.stroke");            // working
  c.advance(60000); t.mark("paint.stroke");          // a break
  c.advance(500); t.mark("paint.stroke");            // working again
  const s = t.summary();
  assertEquals(s.durationMs, 61000, "wall clock covers the whole thing");
  assertEquals(s.activeMs, 1000, "but only the working time counts as effort");
  assertEquals(s.longestIdleMs, 60000);
});

Deno.test("a long session is bounded, and says how much of the trace it dropped", () => {
  const c = clock();
  const t = new SessionTelemetry({ now: c.now, wall: () => 0, maxEvents: 10 });
  for (let i = 0; i < 25; i++) { c.advance(1); t.time("paint.stroke", i); }
  const s = t.summary();
  assertEquals(s.events.length, 10, "the raw trace is capped");
  assertEquals(s.eventsDropped, 15, "and says so rather than pretending");
  assertEquals(s.counts["paint.stroke"], 25, "the counts stay complete");
  assertEquals(s.durations["paint.stroke"].n, 25, "and so do the durations");
});

Deno.test("totals accumulate across a session without an event each", () => {
  const t = new SessionTelemetry({ wall: () => 0 });
  t.add("paint.voxels.net", 120);
  t.add("paint.voxels.net", -30);
  t.add("paint.voxels.net", 15);
  assertEquals(t.total("paint.voxels.net"), 105);
  assertEquals(t.summary().totals["paint.voxels.net"], 105);
  assertEquals(t.summary().counts["paint.voxels.net"], undefined, "a total is not an event");
});

Deno.test("the gaps report names what would block publishing this session", () => {
  const t = new SessionTelemetry({ wall: () => 0 });
  const bare = telemetryGaps(t.summary());
  assert(bare.includes("annotator name"), bare.join(", "));
  assert(bare.includes("series being annotated"), bare.join(", "));
  assert(bare.includes("no editing was recorded"), bare.join(", "));

  t.provenance = {
    annotator: { name: "Doe^Jane", institution: "Example Hospital" },
    producer: { name: "SlicerLive", version: "abc1234" },
  };
  t.subject = { seriesInstanceUID: "1.2.3.4", subjectId: "LNQ-001" };
  t.mark("paint.stroke");
  assertEquals(telemetryGaps(t.summary()), [], "a complete session has no gaps");
});

Deno.test("reset starts a new case but keeps the session identity", () => {
  const c = clock();
  const t = new SessionTelemetry({ now: c.now, wall: () => 0, session: "fixed" });
  t.mark("paint.stroke");
  t.add("paint.voxels.net", 10);
  c.advance(5000);
  t.reset();
  assertEquals(t.session, "fixed");
  const s = t.summary();
  assertEquals(s.counts, {});
  assertEquals(s.totals, {});
  assertEquals(s.durationMs, 0);
});

Deno.test("a recorder is always installed, so nothing is lost for want of switching it on", () => {
  const before = telemetry();
  assert(before instanceof SessionTelemetry, "there is one by default");
  setTelemetry(new SessionTelemetry({ session: "mine" }));
  assertEquals(telemetry().session, "mine");
  setTelemetry(before);
});
