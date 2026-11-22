// T2: what LabelSurfaceBaker's outer surface keeps and closes, measured at the middle of a one-voxel
// sheet and of a one-voxel gap between two slabs (planar, so the 1D analysis of the smoothing holds).
//   deno test -A --unstable-webgpu render/label-surface.gpu.test.ts
//
// At Slicer's default smoothing (σ = 0.85 voxel, SmoothingFactor 0.5), for a one-voxel sheet and gap:
//   - twicing (2·G·f − G·G·f of the signed distance) keeps the sheet AND keeps the gap open;
//   - a plain Gaussian of the distance loses the sheet and fuses the gap;
//   - the 0.5 level set of the blurred inside/outside mask (JfaSdfBaker's surface) loses the sheet and
//     fuses the gap too.
// That is the case for the twicing in Slicer/Slicer#9570, and the reason the comparison demo
// (algorithms/demos/segcompare.html) exists. Also checked: the deepest-voxel rule, gap filling at
// σ ≥ 1, and that an opacity change alone does not ask for a bake.
import { assert } from "../mrson/assert.ts";
import { initDevice } from "./device.ts";
import { EditableSegmentation } from "../algorithms/editable-segmentation.ts";
import { type LabelSurfaceBakeOpts, LabelSurfaceBaker } from "./label-surface-bake.ts";

const hasGpu = !!(globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
const N = 40;
const DIMS: [number, number, number] = [N, N, N];
const IJK = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];   // 1 mm voxels
const SHEET_Z = 10, GAP_Z = 27;

function labelmap(): Uint8Array {
  const lab = new Uint8Array(N * N * N);
  for (let z = 0; z < N; z++) for (let y = 8; y < 32; y++) for (let x = 8; x < 32; x++) {
    const i = (z * N + y) * N + x;
    if (z === SHEET_Z) lab[i] = 1;                                     // a sheet one voxel thick
    if ((z >= GAP_Z - 3 && z < GAP_Z) || (z > GAP_Z && z <= GAP_Z + 3)) lab[i] = 2;   // slabs, one-voxel gap
  }
  return lab;
}

Deno.test({ name: "label surface: thin sheets and gaps through the smoothing", ignore: !hasGpu, sanitizeResources: false, sanitizeOps: false, async fn() {
  const gpu = await initDevice();
  const seg = new EditableSegmentation(gpu.device, DIMS, { ijkToRAS: IJK });
  seg.loadLabelmap(labelmap());
  const at = async (opts: Partial<LabelSurfaceBakeOpts>) => {
    const b = new LabelSurfaceBaker(gpu.device, seg.masterTexture(), DIMS, IJK, opts);
    b.setLabel(1, [1, 0, 0], 1); b.setLabel(2, [0, 0, 1], 1);
    b.bake();
    const { s } = await b.readSurface();
    const [dx, dy] = b.dims, p = b.pad;
    const v = (x: number, y: number, z: number) => s[((z + p) * dy + (y + p)) * dx + (x + p)];
    const r = { sheet: v(20, 20, SHEET_Z), gap: v(20, 20, GAP_Z) };
    b.destroy();
    return r;
  };
  const base = { sigmaVoxels: 0.85, keepDeepest: false, fillGaps: false };
  const tw = await at({ ...base, outer: "twicing" });
  const bl = await at({ ...base, outer: "blur" });
  const mk = await at({ ...base, outer: "mask" });
  const deep = await at({ ...base, outer: "blur", keepDeepest: true });
  const filled = await at({ sigmaVoxels: 1, outer: "twicing", keepDeepest: false, fillGaps: true });
  console.log(JSON.stringify({ tw, bl, mk, deep, filled }));
  assert(tw.sheet < 0, `twicing keeps the one-voxel sheet (s=${tw.sheet})`);
  assert(tw.gap > 0, `twicing keeps the one-voxel gap open (s=${tw.gap})`);
  assert(bl.sheet > 0 && bl.gap < 0, `a plain blur loses the sheet and fuses the gap (${JSON.stringify(bl)})`);
  assert(mk.sheet > 0 && mk.gap < 0, `the blurred mask loses the sheet and fuses the gap (${JSON.stringify(mk)})`);
  assert(deep.sheet < 0, `the deepest-voxel rule keeps the sheet even under a plain blur (s=${deep.sheet})`);
  assert(filled.gap < 0, `at σ = 1 voxel a one-voxel gap is filled, as Slicer does (s=${filled.gap})`);

  // A colour or an opacity change is a palette write; only showing or hiding asks for a bake.
  const b = new LabelSurfaceBaker(gpu.device, seg.masterTexture(), DIMS, IJK);
  assert(b.setLabel(3, [1, 1, 1], 1), "showing a label changes visibility");
  assert(!b.setLabel(3, null, 0.4), "an opacity change does not");
  assert(!b.setLabel(3, [0, 1, 0], null), "a colour change does not");
  assert(b.setLabel(3, null, 0), "hiding it does");
  b.destroy();
  gpu.device.destroy();
} });
