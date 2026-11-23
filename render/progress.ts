// Progress reporting shared by loaders, bakers and demos (DRY). One shape everywhere — the
// { msg, frac } that idc_tools' loaders already post — so a demo can show loading and rendering
// with the same status line and the same bar.

/** What is happening, and how far along it is (0..1) when that is known. */
export interface Progress {
  msg: string;
  frac?: number;
}
export type ProgressFn = (p: Progress) => void;

/** Re-map a sub-task's 0..1 into [lo, hi] of an overall bar, optionally prefixing its message.
 *  Returns undefined for an undefined sink, so it can be passed straight through as an option. */
export function subProgress(fn: ProgressFn | undefined, lo: number, hi: number, prefix = ""): ProgressFn | undefined {
  if (!fn) return undefined;
  return (p) => fn({
    msg: prefix + p.msg,
    frac: p.frac === undefined ? undefined : lo + (hi - lo) * Math.max(0, Math.min(1, p.frac)),
  });
}

/** "msg — 42%", or just "msg" when the fraction is unknown. */
export function formatProgress(p: Progress): string {
  return p.frac === undefined || !Number.isFinite(p.frac) ? p.msg : `${p.msg} — ${Math.round(Math.max(0, Math.min(1, p.frac)) * 100)}%`;
}

/** Resolve once the browser has had a chance to PAINT, so a status set just before a long
 *  synchronous step is on screen during it rather than after it. requestAnimationFrame, then a
 *  task (the paint follows the frame's rAF callbacks). The timer fallback matters: a hidden or
 *  minimised window runs no rAF at all, and waiting on one there would stall the load for good. */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const go = () => { if (!done) { done = true; setTimeout(resolve, 0); } };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(go);
    setTimeout(go, 100);
  });
}
