// Session telemetry for real annotation work.
//
// This exists because the SlicerLive / MRCOM path is about to be used by domain experts producing
// ground truth for retraining (LNQ, PanTS), and two different questions have to be answerable
// afterwards from the record alone:
//
//   1. Is this label trustworthy, and who should be credited?  Who drew it, with what credentials,
//      on which series, with which tools, how long they spent, and how much they went back and
//      corrected themselves.  Nobody can reconstruct that by hand across many experts and cases,
//      and a publication needs it.
//   2. Did the tool get in the way?  A session where the brush lagged produces worse labels than
//      the same expert on a responsive machine, so latency is not an engineering vanity metric
//      here - it is a quality covariate, and it has to be recorded per session to be usable as one.
//
// Design constraints, in order:
//   - NEVER in front of the user.  Recording an event is one object pushed onto an array: no
//      serialization, no I/O, no aggregation.  Everything derived is computed in `summary()`, which
//      runs when someone asks for the report, not while a hand is moving.
//   - Bounded.  A long session must not grow without limit; raw events are capped and the overflow
//      counted honestly rather than silently dropped.
//   - DOM-free and clock-injectable, so it runs in Deno, in the browser, and in a test.
//   - Holds identifiers (series UIDs, annotator names) in memory and exports them only when asked.
//      It is a record to be attached to the work deliberately, not a beacon; nothing here sends.

import type { Provenance } from "./dicom/annotator.ts";

/** One recorded thing. `ms` is present when the event measured a duration. */
export interface TelemetryEvent {
  /** Milliseconds since the recorder was created (monotonic, so a clock change cannot reorder). */
  t: number;
  kind: string;
  ms?: number;
  fields?: Record<string, unknown>;
}

/** Exact distribution of a timed kind. Percentiles are exact because the samples are kept. */
export interface DurationStats {
  n: number;
  sum: number;
  min: number;
  max: number;
  mean: number;
  p50: number;
  p90: number;
  p99: number;
  /** Samples beyond the cap, excluded from the percentiles above. 0 in any normal session. */
  dropped: number;
}

export interface TelemetrySummary {
  session: string;
  started: string;
  ended: string;
  /** Wall clock from the first event to the last. */
  durationMs: number;
  /** Wall clock minus every gap longer than `idleGapMs` - the time actually spent working. */
  activeMs: number;
  /** Longest single pause, so "two hours" can be told apart from "20 minutes and a lunch break". */
  longestIdleMs: number;
  provenance?: Provenance;
  /** What was being annotated. Free-form so a caller can add its own keys. */
  subject?: Record<string, unknown>;
  counts: Record<string, number>;
  durations: Record<string, DurationStats>;
  /** Totals a caller accumulated with `add` (painted voxels, bytes stored, ...). */
  totals: Record<string, number>;
  /** Raw events, oldest first, capped at `maxEvents`. */
  events: TelemetryEvent[];
  /** Events discarded because the cap was reached. */
  eventsDropped: number;
}

export interface TelemetryOptions {
  session?: string;
  /** Injectable monotonic clock in ms. Defaults to performance.now(), falling back to Date.now(). */
  now?: () => number;
  /** Wall-clock stamp for the report's `started`/`ended`. Defaults to Date.now(). */
  wall?: () => number;
  /** Raw events kept. The derived report stays complete past this; only the trace is truncated. */
  maxEvents?: number;
  /** Duration samples kept per kind, for exact percentiles. */
  maxSamples?: number;
  /** A gap longer than this does not count as working time. 60 s by default. */
  idleGapMs?: number;
}

const DEFAULTS = { maxEvents: 20000, maxSamples: 65536, idleGapMs: 60000 };

function monotonic(): () => number {
  const p = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof p?.now === "function" ? () => p.now!() : () => Date.now();
}

export class SessionTelemetry {
  readonly session: string;
  provenance?: Provenance;
  subject?: Record<string, unknown>;

  private now: () => number;
  private wall: () => number;
  private maxEvents: number;
  private maxSamples: number;
  private idleGapMs: number;
  private t0: number;
  private wall0: number;
  private ev: TelemetryEvent[] = [];
  private evDropped = 0;
  private countBy = new Map<string, number>();
  private totalBy = new Map<string, number>();
  private samples = new Map<string, number[]>();
  private sampleDropped = new Map<string, number>();
  private lastT = 0;
  private idleSum = 0;
  private longestIdle = 0;

  constructor(options: TelemetryOptions = {}) {
    this.now = options.now ?? monotonic();
    this.wall = options.wall ?? (() => Date.now());
    this.maxEvents = options.maxEvents ?? DEFAULTS.maxEvents;
    this.maxSamples = options.maxSamples ?? DEFAULTS.maxSamples;
    this.idleGapMs = options.idleGapMs ?? DEFAULTS.idleGapMs;
    this.t0 = this.now();
    this.wall0 = this.wall();
    this.session = options.session ?? `s${this.wall0.toString(36)}`;
  }

  /** Record something that happened. The whole hot path is this function. */
  mark(kind: string, fields?: Record<string, unknown>): void {
    this.record(kind, undefined, fields);
  }

  /** Record something that took `ms`. Samples feed the exact percentiles in `summary()`. */
  time(kind: string, ms: number, fields?: Record<string, unknown>): void {
    this.record(kind, ms, fields);
  }

  /** Start a stopwatch; call the returned function when the thing finishes. */
  start(kind: string): (fields?: Record<string, unknown>) => number {
    const begin = this.now();
    return (fields?: Record<string, unknown>) => {
      const ms = this.now() - begin;
      this.record(kind, ms, fields);
      return ms;
    };
  }

  /** Record how long ago something started - for latency measured from a timestamp you were handed
   *  (a pointer event's own `timeStamp`, say) rather than from a stopwatch you started. */
  since(kind: string, startedAt: number, fields?: Record<string, unknown>): number {
    const ms = Math.max(0, this.now() - startedAt);
    this.record(kind, ms, fields);
    return ms;
  }

  /** Accumulate a running total (voxels painted, bytes stored). Not an event; no trace entry. */
  add(key: string, amount: number): void {
    if (!Number.isFinite(amount)) return;
    this.totalBy.set(key, (this.totalBy.get(key) ?? 0) + amount);
  }

  count(kind: string): number { return this.countBy.get(kind) ?? 0; }
  total(key: string): number { return this.totalBy.get(key) ?? 0; }

  private record(kind: string, ms: number | undefined, fields?: Record<string, unknown>): void {
    const t = this.now() - this.t0;
    // Idle accounting is incremental, so `activeMs` costs nothing at report time.
    if (this.countBy.size > 0 || this.ev.length > 0) {
      const gap = t - this.lastT;
      if (gap > this.idleGapMs) this.idleSum += gap;
      if (gap > this.longestIdle) this.longestIdle = gap;
    }
    this.lastT = t;
    this.countBy.set(kind, (this.countBy.get(kind) ?? 0) + 1);
    if (ms !== undefined && Number.isFinite(ms)) {
      let s = this.samples.get(kind);
      if (!s) { s = []; this.samples.set(kind, s); }
      if (s.length < this.maxSamples) s.push(ms);
      else this.sampleDropped.set(kind, (this.sampleDropped.get(kind) ?? 0) + 1);
    }
    if (this.ev.length < this.maxEvents) {
      const e: TelemetryEvent = { t, kind };
      if (ms !== undefined) e.ms = ms;
      if (fields) e.fields = fields;
      this.ev.push(e);
    } else this.evDropped++;
  }

  /** Everything derived, computed here and not while the user is working. */
  summary(): TelemetrySummary {
    const span = this.lastT;
    const durations: Record<string, DurationStats> = {};
    for (const [kind, raw] of this.samples) {
      const s = [...raw].sort((a, b) => a - b);
      const at = (q: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
      let sum = 0;
      for (const v of s) sum += v;
      durations[kind] = {
        n: s.length, sum, min: s[0], max: s[s.length - 1], mean: sum / s.length,
        p50: at(0.5), p90: at(0.9), p99: at(0.99),
        dropped: this.sampleDropped.get(kind) ?? 0,
      };
    }
    return {
      session: this.session,
      started: new Date(this.wall0).toISOString(),
      ended: new Date(this.wall0 + span).toISOString(),
      durationMs: span,
      activeMs: Math.max(0, span - this.idleSum),
      longestIdleMs: this.longestIdle,
      provenance: this.provenance,
      subject: this.subject,
      counts: Object.fromEntries([...this.countBy].sort(([a], [b]) => a < b ? -1 : 1)),
      durations,
      totals: Object.fromEntries([...this.totalBy].sort(([a], [b]) => a < b ? -1 : 1)),
      events: this.ev,
      eventsDropped: this.evDropped,
    };
  }

  /** Forget everything but the identity - for starting a new case in the same application. */
  reset(): void {
    this.ev = []; this.evDropped = 0;
    this.countBy.clear(); this.totalBy.clear(); this.samples.clear(); this.sampleDropped.clear();
    this.t0 = this.now(); this.wall0 = this.wall();
    this.lastT = 0; this.idleSum = 0; this.longestIdle = 0;
  }
}

/** What is still missing before this session's record could be published. Mirrors
 *  `provenanceGaps` (logic/dicom/annotator.ts), which covers the identity half; this covers the
 *  half that only the running application knows. */
export function telemetryGaps(s: TelemetrySummary): string[] {
  const gaps: string[] = [];
  if (!s.provenance?.annotator?.name) gaps.push("annotator name");
  if (!s.provenance?.annotator?.institution) gaps.push("annotator institution");
  if (!s.provenance?.producer?.version) gaps.push("software version");
  const subj = s.subject ?? {};
  if (!subj.seriesInstanceUID) gaps.push("series being annotated");
  if (!subj.subjectId && !subj.studyInstanceUID) gaps.push("subject or study identifier");
  if (!s.counts["paint.stroke"] && !s.counts["effect.apply"]) gaps.push("no editing was recorded");
  return gaps;
}

// The recorder the instrumented code reports to. Always present, because a session that turns out
// to matter cannot be re-run: the cost of recording is one array push, and the cost of having had
// it switched off is the whole session.
let active = new SessionTelemetry();

export function telemetry(): SessionTelemetry { return active; }

/** Install a recorder (a fresh one per case, or one with an injected clock in a test).
 *
 *  Identity carries over unless the new recorder brought its own: a new case in the same sitting is
 *  the same person, and re-entering their name per case is how a session ends up unattributed. */
export function setTelemetry(t: SessionTelemetry): SessionTelemetry {
  if (!t.provenance && active.provenance) t.provenance = active.provenance;
  active = t;
  return t;
}
