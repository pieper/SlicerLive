// T1: reading back what we write, and reading it the way the STANDARD says rather than the way we
// happen to emit it — frames are placed by their own position, in deliberately shuffled order.
import { assert, assertAlmostEquals, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { writeDicomSegOnGrid } from "./segmentation-grid.ts";
import { writeDicomReg } from "./registration.ts";
import { readDicomReg, readDicomSeg } from "./segmentation-read.ts";
import { getDcmjs } from "../mrcom/dcmjs.ts";

const FOR = "1.2.3.4.5.100";
async function reference(): Promise<ArrayBuffer> {
  const d = await getDcmjs();
  return d.data.datasetToDict({
    PatientID: "LNQ-1", StudyInstanceUID: "1.2.3.4.5", SeriesInstanceUID: "1.2.3.4.5.6",
    SOPInstanceUID: "1.2.3.4.5.6.7", SOPClassUID: "1.2.840.10008.5.1.4.1.1.2",
    Modality: "CT", FrameOfReferenceUID: FOR,
    _meta: {
      TransferSyntaxUID: { vr: "UI", Value: ["1.2.840.10008.1.2.1"] },
      MediaStorageSOPClassUID: { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.2"] },
      MediaStorageSOPInstanceUID: { vr: "UI", Value: ["1.2.3.4.5.6.7"] },
    },
  }).write() as ArrayBuffer;
}

function phantom() {
  const dims: [number, number, number] = [9, 7, 6];
  const lab = new Uint8Array(9 * 7 * 6);
  const at = (i: number, j: number, k: number) => (k * 7 + j) * 9 + i;
  for (const k of [1, 2, 4]) for (let j = 2; j < 5; j++) for (let i = 3; i < 6; i++) lab[at(i, j, k)] = 1;
  lab[at(8, 0, 5)] = 2;
  return { dims, lab, at };
}

Deno.test("a written segmentation reads back voxel for voxel, with its grid intact", async () => {
  const { dims, lab } = phantom();
  const w = await writeDicomSegOnGrid({
    referenceInstance: await reference(), labelmap: lab, dims,
    spacing: [2, 3, 4], originLPS: [-10, -20, -30], orientationLPS: [1, 0, 0, 0, 1, 0],
    frameOfReferenceUID: FOR,
    segments: [{ labelValue: 1, name: "liver", color: [0.8, 0.3, 0.2] }, { labelValue: 2, name: "spleen" }],
  });
  const r = await readDicomSeg(w.bytes.buffer as ArrayBuffer);
  // A SEG stores frames only where a segment exists, so reading one back recovers the OCCUPIED
  // extent, not the grid it was cut from. The phantom occupies k = 1..5 of six slices, so the
  // volume comes back five slices deep with its origin one slice in. That is not a loss: the
  // ijkToRAS places it correctly, which is the whole point of carrying the geometry.
  assertEquals(r.dims, [9, 7, 5]);
  assertEquals(r.spacing, [2, 3, 4]);
  assertEquals(r.originLPS, [-10, -20, -30 + 4]);
  assertEquals(r.frameOfReferenceUID, FOR);
  assertEquals(r.droppedFrames, 0);
  assertEquals(r.segments.map((s) => s.name), ["liver", "spleen"]);
  assertEquals(r.segments.map((s) => s.voxels), [27, 1]);
  // Same voxels, shifted by that one slice.
  let diff = 0;
  for (let k = 0; k < 5; k++) {
    for (let i = 0; i < 9 * 7; i++) {
      if (lab[(k + 1) * 63 + i] !== r.labels[k * 63 + i]) diff++;
    }
  }
  assertEquals(diff, 0, `${diff} voxels differ`);
  // The colour survives the CIELab round trip well enough to be recognisable.
  const c = r.segments[0].color!;
  assertAlmostEquals(c[0], 0.8, 0.08);
  assertAlmostEquals(c[1], 0.3, 0.08);
  assertAlmostEquals(c[2], 0.2, 0.08);
});

Deno.test("frames are placed by POSITION, not by their order in the file", async () => {
  const d = await getDcmjs();
  const { dims, lab } = phantom();
  const w = await writeDicomSegOnGrid({
    referenceInstance: await reference(), labelmap: lab, dims,
    spacing: [2, 3, 4], originLPS: [-10, -20, -30], orientationLPS: [1, 0, 0, 0, 1, 0],
    frameOfReferenceUID: FOR,
    segments: [{ labelValue: 1, name: "liver" }, { labelValue: 2, name: "spleen" }],
  });
  // Reverse the frames AND their per-frame groups together: still a conformant object, just not
  // in slice order. A reader that trusts file order would now produce a mirrored volume.
  const ds = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
    // deno-lint-ignore no-explicit-any
  ) as Record<string, any>;
  const area = 9 * 7;
  const raw = new Uint8Array(ArrayBuffer.isView(ds.PixelData) ? ds.PixelData.buffer : ds.PixelData[0]);
  const nf = ds.NumberOfFrames;
  const bitAt = (n: number) => (raw[n >> 3] >> (n & 7)) & 1;
  const flipped = new Uint8Array(raw.length);
  for (let f = 0; f < nf; f++) {
    const src = (nf - 1 - f) * area;
    for (let i = 0; i < area; i++) if (bitAt(src + i)) { const b = f * area + i; flipped[b >> 3] |= 1 << (b & 7); }
  }
  ds.PixelData = flipped.buffer.slice(0);
  ds.PerFrameFunctionalGroupsSequence = [...ds.PerFrameFunctionalGroupsSequence].reverse();
  ds._vrMap = { PixelData: "OB" };
  ds._meta = {
    TransferSyntaxUID: { vr: "UI", Value: ["1.2.840.10008.1.2.1"] },
    MediaStorageSOPClassUID: { vr: "UI", Value: [String(ds.SOPClassUID)] },
    MediaStorageSOPInstanceUID: { vr: "UI", Value: [String(ds.SOPInstanceUID)] },
  };
  const shuffled = d.data.datasetToDict(ds).write() as ArrayBuffer;

  // Identical to the in-order read: a reader that trusted file order would mirror the volume.
  const inOrder = await readDicomSeg(w.bytes.buffer as ArrayBuffer);
  const r = await readDicomSeg(shuffled);
  assertEquals(r.dims, inOrder.dims);
  let diff = 0;
  for (let i = 0; i < r.labels.length; i++) if (inOrder.labels[i] !== r.labels[i]) diff++;
  assertEquals(diff, 0, `${diff} voxels differ after shuffling the frame order`);
});

Deno.test("a registration reads back, and comes out in RAS as well as LPS", async () => {
  const ras = [1, 0, 0, 5, 0, 1, 0, -10, 0, 0, 1, 200, 0, 0, 0, 1];
  const w = await writeDicomReg({
    referenceInstance: await reference(),
    fixed: { frameOfReferenceUID: FOR },
    moving: [{ frameOfReferenceUID: "1.2.3.4.5.200", matrixRAS: ras }],
  });
  const r = await readDicomReg(w.bytes.buffer as ArrayBuffer);
  assertEquals(r.frameOfReferenceUID, FOR);
  assertEquals(r.items.length, 2);
  assertEquals(r.items[0].frameOfReferenceUID, FOR);
  // Stored in LPS...
  assertAlmostEquals(r.items[1].matrixLPS[3], -5, 1e-6);
  assertAlmostEquals(r.items[1].matrixLPS[7], 10, 1e-6);
  // ...and handed back in RAS, matching what went in. The conjugation is its own inverse, so a
  // sign error on the way out and a matching one on the way in would cancel HERE but not in
  // Slicer -- which is why registration.test.ts pins the LPS values independently.
  for (let i = 0; i < 16; i++) assertAlmostEquals(r.items[1].matrixRAS[i], ras[i], 1e-6, `element ${i}`);
});

Deno.test("objects that are not what they claim are refused", async () => {
  const ref = await reference();
  await assertRejects(() => readDicomSeg(ref), Error, "not a Segmentation");
  await assertRejects(() => readDicomReg(ref), Error, "not a Spatial Registration");
});
