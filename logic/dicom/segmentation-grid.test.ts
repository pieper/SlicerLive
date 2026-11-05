// T1: a Segmentation on its own grid. The bit packing and the per-frame geometry are the two
// things that make a SEG load correctly in one viewer and sheared in another, so both are
// reconstructed from the written bytes rather than trusted.
import { assert, assertAlmostEquals, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { writeDicomSegOnGrid } from "./segmentation-grid.ts";
import { getDcmjs } from "../mrcom/dcmjs.ts";

const FOR = "1.2.3.4.5.100";
const STUDY = "1.2.3.4.5";

async function reference(): Promise<ArrayBuffer> {
  const d = await getDcmjs();
  return d.data.datasetToDict({
    PatientName: "DOE^JANE", PatientID: "LNQ-1", PatientSex: "F",
    StudyInstanceUID: STUDY, StudyID: "S1", StudyDate: "19600608",
    SeriesInstanceUID: "1.2.3.4.5.6", SOPInstanceUID: "1.2.3.4.5.6.7",
    SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Modality: "CT", FrameOfReferenceUID: FOR,
    _meta: {
      TransferSyntaxUID: { vr: "UI", Value: ["1.2.840.10008.1.2.1"] },
      MediaStorageSOPClassUID: { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.2"] },
      MediaStorageSOPInstanceUID: { vr: "UI", Value: ["1.2.3.4.5.6.7"] },
    },
  }).write() as ArrayBuffer;
}

/** A labelmap with two segments on known slices. */
function phantom() {
  const dims: [number, number, number] = [8, 6, 5];
  const lab = new Uint8Array(8 * 6 * 5);
  const at = (i: number, j: number, k: number) => (k * 6 + j) * 8 + i;
  // Segment 1: a 2x2 block on slices 1 and 2.
  for (const k of [1, 2]) for (let j = 2; j < 4; j++) for (let i = 3; i < 5; i++) lab[at(i, j, k)] = 1;
  // Segment 2: a single voxel on slice 4, at a corner so a transposed read would be obvious.
  lab[at(7, 0, 4)] = 2;
  return { dims, lab, at };
}

const BASE = {
  dims: [8, 6, 5] as [number, number, number],
  spacing: [2, 3, 4] as [number, number, number],
  originLPS: [-10, -20, -30] as [number, number, number],
  orientationLPS: [1, 0, 0, 0, 1, 0],
  frameOfReferenceUID: FOR,
  segments: [
    { labelValue: 1, name: "liver", color: [0.7, 0.4, 0.3] },
    { labelValue: 2, name: "spleen", color: [0.5, 0.2, 0.25] },
  ],
};

Deno.test("only the slices a segment occupies are written", async () => {
  const { lab } = phantom();
  const w = await writeDicomSegOnGrid({ ...BASE, referenceInstance: await reference(), labelmap: lab });
  assertEquals(w.numberOfFrames, 3);                 // 2 for liver, 1 for spleen
  assertEquals(w.segments.map((s) => [s.name, s.frames, s.voxels]), [["liver", 2, 8], ["spleen", 1, 1]]);
  assertEquals(w.emptySegments, []);
  assertEquals(w.frameOfReferenceUID, FOR);
  assertEquals(w.studyInstanceUID, STUDY);
});

Deno.test("the pixel data round-trips, voxel for voxel", async () => {
  const d = await getDcmjs();
  const { dims, lab, at } = phantom();
  const w = await writeDicomSegOnGrid({ ...BASE, referenceInstance: await reference(), labelmap: lab });
  const back = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
  );
  assertEquals(back.BitsAllocated, 1);
  assertEquals(back.SegmentationType, "BINARY");
  assertEquals([back.Columns, back.Rows, back.NumberOfFrames], [8, 6, 3]);

  // Unpack exactly as PS3.5 8.1.1 says: one bit stream over all frames, least significant bit
  // first. If the writer had padded each frame to a byte, this would come out sheared.
  const raw = new Uint8Array(ArrayBuffer.isView(back.PixelData) ? back.PixelData.buffer : back.PixelData[0]);
  const area = 8 * 6;
  const bitAt = (n: number) => (raw[n >> 3] >> (n & 7)) & 1;
  const perFrame = back.PerFrameFunctionalGroupsSequence;
  let mismatches = 0;
  for (let f = 0; f < 3; f++) {
    const seg = perFrame[f].SegmentIdentificationSequence[0].ReferencedSegmentNumber;
    const k = perFrame[f].FrameContentSequence[0].InStackPositionNumber - 1;
    for (let j = 0; j < 6; j++) {
      for (let i = 0; i < 8; i++) {
        const want = lab[at(i, j, k)] === seg ? 1 : 0;
        if (bitAt(f * area + j * 8 + i) !== want) mismatches++;
      }
    }
  }
  assertEquals(mismatches, 0, `${mismatches} voxels differ after a round trip`);
  void dims;
});

Deno.test("each frame's position comes from the labelmap's OWN grid", async () => {
  const d = await getDcmjs();
  const { lab } = phantom();
  const w = await writeDicomSegOnGrid({ ...BASE, referenceInstance: await reference(), labelmap: lab });
  const back = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
  );
  // Slice spacing is 4 mm along +z from origin -30.
  const pos = back.PerFrameFunctionalGroupsSequence.map((f: Record<string, never>) =>
    (f.PlanePositionSequence as unknown as { ImagePositionPatient: string[] }[])[0].ImagePositionPatient.map(Number)
  );
  assertEquals(pos[0], [-10, -20, -30 + 4 * 1]);
  assertEquals(pos[1], [-10, -20, -30 + 4 * 2]);
  assertEquals(pos[2], [-10, -20, -30 + 4 * 4]);
  // PixelSpacing is (row, column) = (j, i) -- the trap this codebase has already documented once.
  const pm = back.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0];
  assertAlmostEquals(Number(pm.PixelSpacing[0]), 3, 1e-9);   // between rows = j
  assertAlmostEquals(Number(pm.PixelSpacing[1]), 2, 1e-9);   // between columns = i
  assertAlmostEquals(Number(pm.SpacingBetweenSlices), 4, 1e-9);
});

Deno.test("an oblique orientation puts the slice step along the plane normal", async () => {
  const d = await getDcmjs();
  const { lab } = phantom();
  // Columns along +x, rows along +z: the normal is then -y.
  const w = await writeDicomSegOnGrid({
    ...BASE, referenceInstance: await reference(), labelmap: lab,
    orientationLPS: [1, 0, 0, 0, 0, 1],
  });
  const back = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
  );
  const p0 = back.PerFrameFunctionalGroupsSequence[0].PlanePositionSequence[0].ImagePositionPatient.map(Number);
  // cross([1,0,0],[0,0,1]) = [0,-1,0]; slice 1 at 4 mm => y shifts by -4.
  assertEquals(p0, [-10, -20 - 4, -30]);
});

Deno.test("the object carries what a reader needs to order and place it", async () => {
  const d = await getDcmjs();
  const { lab } = phantom();
  const w = await writeDicomSegOnGrid({
    ...BASE, referenceInstance: await reference(), labelmap: lab,
    sourceSeriesInstanceUID: "1.2.3.4.5.6",
    sourceSopInstanceUIDs: ["1.2.3.4.5.6.7", "1.2.3.4.5.6.8"],
  });
  const back = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
  );
  assertEquals(back.DimensionOrganizationSequence.length, 1);
  assertEquals(back.DimensionIndexSequence.length, 2);
  assertEquals(back.ImageType, ["DERIVED", "PRIMARY"]);
  assertEquals(back.PhotometricInterpretation, "MONOCHROME2");
  // Type 1 on every segment: without these, dcmqi and Slicer complain.
  for (const s of back.SegmentSequence) {
    assert(s.SegmentedPropertyCategoryCodeSequence?.[0]?.CodeValue, "missing category code");
    assert(s.SegmentedPropertyTypeCodeSequence?.[0]?.CodeValue, "missing type code");
    assertEquals(s.RecommendedDisplayCIELabValue.length, 3);
  }
  assertEquals(back.ReferencedSeriesSequence[0].ReferencedInstanceSequence.length, 2);
  // It is tied to the images by the FRAME OF REFERENCE, which is what places it.
  assertEquals(back.FrameOfReferenceUID, FOR);
});

Deno.test("a segment with no voxels is reported, not written as empty frames", async () => {
  const { lab } = phantom();
  const w = await writeDicomSegOnGrid({
    ...BASE, referenceInstance: await reference(), labelmap: lab,
    segments: [...BASE.segments, { labelValue: 9, name: "pancreas" }],
  });
  assertEquals(w.emptySegments, ["pancreas"]);
  assertEquals(w.segments.map((s) => s.name), ["liver", "spleen"]);
});

Deno.test("mismatched inputs are refused rather than written wrong", async () => {
  const ref = await reference();
  const { lab } = phantom();
  await assertRejects(
    () => writeDicomSegOnGrid({ ...BASE, referenceInstance: ref, labelmap: lab, dims: [8, 6, 4] }),
    Error,
    "expected",
  );
  await assertRejects(
    () => writeDicomSegOnGrid({ ...BASE, referenceInstance: ref, labelmap: lab, frameOfReferenceUID: "1.2.FOR.A" }),
    Error,
    "not a valid DICOM UID",
  );
  await assertRejects(
    () => writeDicomSegOnGrid({ ...BASE, referenceInstance: ref, labelmap: new Uint8Array(8 * 6 * 5) }),
    Error,
    "no segment holds any voxels",
  );
  await assertRejects(
    () => writeDicomSegOnGrid({ ...BASE, referenceInstance: ref, labelmap: lab, orientationLPS: [1, 0, 0] }),
    Error,
    "6 direction cosines",
  );
});

Deno.test("a labelmap big enough to need multi-byte frames still packs contiguously", async () => {
  // 13 x 5 = 65 bits per frame: the frame boundary falls mid-byte, which is exactly where a
  // per-frame padding bug would show up.
  const dims: [number, number, number] = [13, 5, 3];
  const lab = new Uint8Array(13 * 5 * 3);
  const at = (i: number, j: number, k: number) => (k * 5 + j) * 13 + i;
  for (let k = 0; k < 3; k++) lab[at(12, 4, k)] = 1;        // last voxel of every slice
  const d = await getDcmjs();
  const w = await writeDicomSegOnGrid({
    ...BASE, dims, referenceInstance: await reference(), labelmap: lab,
    segments: [{ labelValue: 1, name: "marker" }],
  });
  const back = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
  );
  const raw = new Uint8Array(ArrayBuffer.isView(back.PixelData) ? back.PixelData.buffer : back.PixelData[0]);
  const area = 13 * 5;
  // One contiguous bit stream, rounded up to a whole byte -- and then to an EVEN byte count,
  // because DICOM data elements must have even length. 3 x 65 bits = 25 bytes becomes 26.
  const bytesNeeded = ((3 * area) + 7) >> 3;
  assertEquals(raw.length, bytesNeeded + (bytesNeeded % 2), "pixel data is not one contiguous bit stream");
  for (let f = 0; f < 3; f++) {
    const n = f * area + (4 * 13 + 12);
    assertEquals((raw[n >> 3] >> (n & 7)) & 1, 1, `frame ${f} marker lost`);
  }
});
