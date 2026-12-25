// A CardProjector for a 2D MPR cell: puts a RAS point on the slice view's pixels, and reports
// whether it lies within the slab currently displayed there. Pairing this with CardOverlay is what
// lets the SAME label cards and the SAME force-directed layout run over a slice view as over the
// 3D scene — the overlay never learns there are two kinds of view, it just asks where a point is.
//
// `depth` follows the camera's convention: > 0 means "visible in this view". For a slice that means
// inside the slab (|distance to the plane| <= half a voxel along the normal, like the slice shader),
// so a card whose anchor has been scrolled away simply drops out instead of sliding to an edge.
import type { Vec3 } from "./mat4.ts";
import type { CardProjector } from "./label-cards.ts";
import type { Orientation, SliceRenderer } from "./slice-renderer.ts";

export function sliceProjector(
  slice: () => SliceRenderer,
  orient: Orientation,
  off01: () => number,
  slabMm: () => number,
): CardProjector {
  return {
    worldToDisplay(p: Vec3, w: number, h: number) {
      const r = slice().rasToView(orient, off01(), p, w / h);
      return { x: r.u * w, y: r.v * h, depth: Math.abs(r.distMm) <= slabMm() ? 1 : -1 };
    },
  };
}
