// Slice-view geometry math ported from vtkMRMLSliceLogic (pure TS, RAS internal). Two functions W2 needs:
//   fitFovToVolume  — vtkMRMLSliceLogic::FitSliceToVolumes: the field of view that frames a volume in a
//                     viewport, fitting the volume to the SMALLER window dimension (the other axis fills by
//                     aspect ratio). Validated against the live-Slicer fixture (harness/fixtures/slicer-startup).
//   offsetRangeResolution — vtkMRMLSliceLogic::GetSliceOffsetRangeResolution: the slider [min,max] + step,
//                     in Slicer's signed slice-offset convention (bounds along the normal, step = spacing).
import type { Orientation } from "../render/slice-renderer.ts";
import { sliceBoundsFor, sliceSpacingFor } from "../render/slice-interactor.ts";
import type { Vec3 } from "../render/mat4.ts";

// The two in-plane RAS axes (row, col) for each orientation — Slicer's slice-view axes.
const IN_PLANE: Record<Orientation, [0 | 1 | 2, 0 | 1 | 2]> = {
  axial: [0, 1],     // R (horizontal), A (vertical)
  coronal: [0, 2],   // R, S
  sagittal: [1, 2],  // A, S
};

/** Fitted [fovX, fovY, slabZ] mm for `orient` framing the RAS box [rasLo,rasHi] in a viewport of viewW×viewH px. */
export function fitFovToVolume(orient: Orientation, rasLo: Vec3, rasHi: Vec3, ijkToRAS: ArrayLike<number>, viewW: number, viewH: number): [number, number, number] {
  const [rx, cy] = IN_PLANE[orient];
  const ex = Math.abs(rasHi[rx] - rasLo[rx]);          // volume extent along the slice row axis
  const ey = Math.abs(rasHi[cy] - rasLo[cy]);          // along the slice col axis
  const slab = sliceSpacingFor(orient, ijkToRAS);
  let fovX: number, fovY: number;
  if (viewH > viewW) { const px = ex / viewW; fovX = ex; fovY = px * viewH; }
  else { const px = ey / viewH; fovY = ey; fovX = px * viewW; }
  return [fovX, fovY, slab];
}

/** As fitFovToVolume, but the WHOLE box is inside the view whatever its shape: the limiting axis fills
 *  the window and the other has margin. Slicer's rule above fits to the smaller window dimension, which
 *  crops a volume that is wider than the window is (a thin slab seen from the side); a page that shows
 *  one image in views of any shape wants this one. Equals SliceRenderer's own zoom-1 frame (fitUV). */
export function containFovToVolume(orient: Orientation, rasLo: Vec3, rasHi: Vec3, ijkToRAS: ArrayLike<number>, viewW: number, viewH: number): [number, number, number] {
  const [rx, cy] = IN_PLANE[orient];
  const ex = Math.abs(rasHi[rx] - rasLo[rx]), ey = Math.abs(rasHi[cy] - rasLo[cy]);
  const px = Math.max(ex / viewW, ey / viewH);
  return [px * viewW, px * viewH, sliceSpacingFor(orient, ijkToRAS)];
}

export interface OffsetRange { min: number; max: number; step: number }

/** Slider range + step for a slice, Slicer's signed offset convention (mm along the normal). */
export function offsetRangeResolution(orient: Orientation, ijkToRAS: ArrayLike<number>, rasLo: Vec3, rasHi: Vec3): OffsetRange {
  const [lo, hi] = sliceBoundsFor(orient, rasLo, rasHi);
  const step = sliceSpacingFor(orient, ijkToRAS) || 1;
  if (hi - lo < step) { const c = (lo + hi) / 2; return { min: c - step, max: c + step, step }; }  // single-slice
  return { min: lo, max: hi, step };
}

/** Canonical SliceToRAS (row-major 16) for an orientation, passing through `center` (RAS). This is what
 *  Slicer's vtkMRMLSliceNode::SetOrientation builds: the standard slice axes (col2 = plane normal) with the
 *  origin kept at the current point. Used by the orientation combo (Reformat). Bases match the Red/Yellow/Green
 *  native slice planes: Axial normal +S, Sagittal normal +R, Coronal normal +A; radiological in-plane axes. */
export function reformatSliceToRAS(orient: Orientation, center: Vec3): number[] {
  const [cx, cy, cz] = center;
  switch (orient) {
    case "axial": return [1, 0, 0, cx, 0, 1, 0, cy, 0, 0, 1, cz, 0, 0, 0, 1];
    case "sagittal": return [0, 0, 1, cx, 1, 0, 0, cy, 0, 1, 0, cz, 0, 0, 0, 1];
    case "coronal": return [1, 0, 0, cx, 0, 0, 1, cy, 0, 1, 0, cz, 0, 0, 0, 1];
  }
}
