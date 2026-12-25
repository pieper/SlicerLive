// Probe card — the single label card that follows the cursor over a segmentation. Andrey Fedorov
// asked for OHIF's "what is under my mouse"; this is that readout, drawn as the SAME museum tag
// CardOverlay already puts over the 3D scene so the two never look like different features.
//
// One card, so the force layout has nothing to push against — what it still buys is the leader
// line back to the probed point and the on-screen clamping, which is why this wraps CardOverlay
// instead of drawing its own box. A projector (render/slice-projector.ts for an MPR cell, the
// VtkCamera for the 3D cell) decides where the anchor lands, so the same mount serves both.

import type { Gpu } from "./device.ts";
import type { Vec3 } from "./mat4.ts";
import type { FontAtlas } from "./sdf-text.ts";
import { CardOverlay, type CardProjector, type CardSpec, type CardStyle } from "./label-cards.ts";

export interface ProbeTarget {
  anchorRAS: Vec3;
  num: number;
  name: string;
  color: [number, number, number];
  subtitle?: string;
  thumbs?: { ap: Uint8ClampedArray; lat: Uint8ClampedArray; size: number };
  /** RAS corners of the thing being probed. Projected each frame into the screen rectangle the
   *  force layout must stay OUTSIDE, so the card is pushed clear of the segment (and of the
   *  cursor on it) instead of landing on top of what you are pointing at. */
  keepOutRAS?: Vec3[];
  /** The cursor, in the view's DEVICE px. The card is kept off it: a tag that lands under the
   *  pointer hides the very thing being probed, and then follows it as you move. */
  cursorPx?: { x: number; y: number; r: number };
}

export interface ProbeCard {
  /** Show the card for this segment at this point, or null to clear. Re-anchoring the SAME
   *  segment keeps the card (and its settled position) instead of popping a new one. */
  set(t: ProbeTarget | null): void;
  current(): number | null;
  /** Composite over a view already rendered this frame (loadOp "load"). Returns true while the
   *  layout is still moving, so the host can keep an animated cell alive one more frame. */
  draw(view: GPUTextureView, w: number, h: number, dpr: number, dtSec: number): boolean;
}

export function mountProbeCard(
  gpu: Gpu,
  format: GPUTextureFormat,
  font: FontAtlas,
  projector: () => CardProjector,
  style?: CardStyle,
): ProbeCard {
  const overlay = new CardOverlay(gpu, format, font, style);
  let shown: ProbeTarget | null = null;
  let dirty = false;
  return {
    set(t) {
      // Only rebuild when the SEGMENT changes. setCards() clears the layout seed, so calling it on
      // every pointermove would re-seed each frame and the card could never settle — it would jitter
      // under the cursor. Moving inside one segment therefore re-anchors the existing spec in place.
      if (t && shown && t.num === shown.num) {
        shown.anchorRAS = t.anchorRAS;
        shown.keepOutRAS = t.keepOutRAS;
        shown.cursorPx = t.cursorPx;
        const sp = overlay.spec(0);
        if (sp) sp.anchorRAS = t.anchorRAS; else dirty = true;
        return;
      }
      shown = t ? { ...t } : null;
      dirty = true;
    },
    current() { return shown?.num ?? null; },
    draw(view, w, h, dpr, dt) {
      if (dirty) {
        const specs: CardSpec[] = shown
          ? [{ anchorRAS: shown.anchorRAS, id: shown.num, title: shown.name, subtitle: shown.subtitle, swatch: shown.color, thumbs: shown.thumbs }]
          : [];
        overlay.setCards(specs, dpr);
        dirty = false;
      }
      if (!shown) return false;
      const proj = projector();
      const cur = shown.cursorPx;
      const reserved = cur ? [{ x: cur.x - cur.r, y: cur.y - cur.r, w: cur.r * 2, h: cur.r * 2 }] : undefined;
      let extra;
      if (shown.keepOutRAS?.length) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const c of shown.keepOutRAS) {
          const q = proj.worldToDisplay(c, w, h);
          minX = Math.min(minX, q.x); maxX = Math.max(maxX, q.x);
          minY = Math.min(minY, q.y); maxY = Math.max(maxY, q.y);
        }
        if (Number.isFinite(minX)) {
          extra = { boundary: { minX: Math.max(minX, 0), minY: Math.max(minY, 0), maxX: Math.min(maxX, w), maxY: Math.min(maxY, h) }, ringGap: 18 * dpr, reserved };
        }
      }
      // With no footprint to ring (the 3D probe), the cursor keep-out is still the whole point.
      if (!extra && reserved) extra = { reserved };
      overlay.render(view, proj, { w, h, dpr }, dt, undefined, extra);
      return !overlay.settled();
    },
  };
}
