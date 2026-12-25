// T1: fit + offset-range math vs the live-Slicer fixture (harness/fixtures/slicer-startup.json = MRHead).
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import { containFovToVolume, fitFovToVolume, offsetRangeResolution, reformatSliceToRAS } from "./slice-logic.ts";
import { fixture } from "../harness/fixtures.ts";

interface Startup { volume: { dims: number[]; ijkToRAS: number[]; rasLo: number[]; rasHi: number[] }; slices: Record<string, { fieldOfView: number[]; dimensions: number[] }> }
const ORIENT: Record<string, "axial" | "coronal" | "sagittal"> = { axial: "axial", coronal: "coronal", sagittal: "sagittal" };

Deno.test("fitFovToVolume matches Slicer's FitSliceToVolumes for MRHead (all 3 orientations)", async () => {
  const s = await fixture<Startup>("slicer-startup.json");
  const { ijkToRAS, rasLo, rasHi } = s.volume;
  for (const [key, sl] of Object.entries(s.slices)) {
    const [w, h] = sl.dimensions;
    const fov = fitFovToVolume(ORIENT[key], rasLo as [number, number, number], rasHi as [number, number, number], ijkToRAS, w, h);
    assertAlmostEquals(fov[0], sl.fieldOfView[0], 0.5, `${key} fovX`);
    assertAlmostEquals(fov[1], sl.fieldOfView[1], 0.5, `${key} fovY`);
    assertAlmostEquals(fov[2], sl.fieldOfView[2], 0.01, `${key} slab`);
  }
});

Deno.test("containFovToVolume: the whole box is in view, the limiting axis fills it", () => {
  const lo: [number, number, number] = [0, 0, 0], hi: [number, number, number] = [400, 300, 100];   // a thin slab
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  // coronal sees R x S = 400 x 100 in a 600x400 window: width limits, so fovX is the 400 mm extent
  const fov = containFovToVolume("coronal", lo, hi, I, 600, 400);
  assertAlmostEquals(fov[0], 400, 1e-9); assertAlmostEquals(fov[1], 400 * 400 / 600, 1e-9);
  // Slicer's rule fits the height (100 mm) there and crops the width to 150 mm
  assertEquals(fitFovToVolume("coronal", lo, hi, I, 600, 400).slice(0, 2), [150, 100]);
  // where the height limits, the two rules agree
  assertEquals(containFovToVolume("axial", lo, hi, I, 600, 400).slice(0, 2), fitFovToVolume("axial", lo, hi, I, 600, 400).slice(0, 2));
});

Deno.test("offsetRangeResolution: bounds along the normal, step = spacing", async () => {
  const s = await fixture<Startup>("slicer-startup.json");
  const { ijkToRAS, rasLo, rasHi } = s.volume;
  const ax = offsetRangeResolution("axial", ijkToRAS, rasLo as [number, number, number], rasHi as [number, number, number]);
  assertAlmostEquals(ax.step, 1.0, 1e-3);                       // MRHead axial spacing
  assert(ax.max - ax.min > 250, "axial range spans the S extent (~256)");
  const sag = offsetRangeResolution("sagittal", ijkToRAS, rasLo as [number, number, number], rasHi as [number, number, number]);
  assertAlmostEquals(sag.step, 1.3, 0.01);                      // sagittal normal is R; spacing 1.3
});

Deno.test("reformatSliceToRAS: canonical planes with the current centre", () => {
  const c: [number, number, number] = [5, -3, 12];
  const ax = reformatSliceToRAS("axial", c);
  // translation column holds the centre
  assertEquals([ax[3], ax[7], ax[11]], [5, -3, 12]);
  // plane normal (col 2) is +S for axial, +R for sagittal, +A for coronal
  const normal = (m: number[]) => [m[2], m[6], m[10]];
  assertEquals(normal(reformatSliceToRAS("axial", c)), [0, 0, 1]);
  assertEquals(normal(reformatSliceToRAS("sagittal", c)), [1, 0, 0]);
  assertEquals(normal(reformatSliceToRAS("coronal", c)), [0, 1, 0]);
});
