// The brush's display channel, separate from its storage channel.
//
// Painting used to reach the screen only through storage: the resident labelmap was re-encoded to a
// content-addressed zarr, the scene node patched, and the display manager then re-fetched and
// re-uploaded the WHOLE volume to re-bake it. That is correct and it is how a peer or a reload sees
// the edit, but it is far too much work to do while a hand is moving - so it ran on a throttle and,
// for the 3D view, effectively on mouse-up.
//
// The brush already holds the authoritative voxels in memory. This bus hands the display exactly the
// box that changed, the moment it changes, so the screen is driven by the paint and not by the
// bookkeeping. The zarr round trip still happens, just no longer in front of the user; a `commit`
// event tells the display that the descriptor about to arrive on the scene node is one whose voxels
// it has already shown, so it can skip re-reading its own work.
//
// Deliberately dependency-free (no LiveScene, no DOM) so logic/ and render/ can both use it without
// an import cycle.

/** The brush touched `lo..hi` (inclusive, IJK) of `labelmap`. Emitted synchronously, so a listener
 *  that uploads the box runs before the stroke's caller gets control back. */
export interface PaintRegionEvent {
  kind: "region";
  segId: string;
  labelmap: Uint8Array;
  dims: [number, number, number];
  lo: [number, number, number];
  hi: [number, number, number];
  /** Non-zero voxels in the whole labelmap, maintained by the brush - free for a live readout. */
  voxels: number;
}

/** The labelmap was stored. `zarr` is the descriptor patched onto the scene node, so a display that
 *  followed the region events can recognize its own voxels coming back and skip the re-read. */
export interface PaintCommitEvent { kind: "commit"; segId: string; zarr: unknown }

/** The resident labelmap was dropped (a discrete effect, a scene change). Any claim to be holding
 *  the current voxels is void. */
export interface PaintResetEvent { kind: "reset"; segId?: string }

export type PaintEvent = PaintRegionEvent | PaintCommitEvent | PaintResetEvent;

const listeners = new Set<(ev: PaintEvent) => void>();

/** Subscribe; returns the unsubscribe. */
export function onPaint(cb: (ev: PaintEvent) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** A listener that throws must not break the stroke, nor the listeners after it. */
export function emitPaint(ev: PaintEvent): void {
  for (const cb of [...listeners]) {
    try { cb(ev); } catch (e) { console.warn("paint listener failed", e); }
  }
}

/** Test helper: drop every listener. */
export function clearPaintListeners(): void { listeners.clear(); }
