// T1: the Spatial Registration writer. The RAS->LPS conjugation is the part that would be wrong in
// a way no validator catches, so it carries most of the weight here.
import { assert, assertAlmostEquals, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  IDENTITY_4X4,
  rasToLpsMatrix,
  SPATIAL_REGISTRATION_SOP_CLASS,
  writeDicomReg,
} from "./registration.ts";
import { getDcmjs } from "../mrcom/dcmjs.ts";

/** A minimal CT instance to inherit identity from. */
async function referenceInstance(over: Record<string, unknown> = {}): Promise<ArrayBuffer> {
  const d = await getDcmjs();
  const ds: Record<string, unknown> = {
    PatientName: "DOE^JANE",
    PatientID: "LNQ-1",
    PatientBirthDate: "19600101",
    PatientSex: "F",
    StudyInstanceUID: "1.2.3.4.5",
    StudyID: "S1",
    StudyDate: "19600608",
    StudyTime: "120000",
    AccessionNumber: "A1",
    SeriesInstanceUID: "1.2.3.4.5.6",
    SOPInstanceUID: "1.2.3.4.5.6.7",
    SOPClassUID: "1.2.840.10008.5.1.4.1.1.2",
    Modality: "CT",
    FrameOfReferenceUID: "1.2.3.4.5.100",
    ...over,
    _meta: {
      TransferSyntaxUID: { vr: "UI", Value: ["1.2.840.10008.1.2.1"] },
      MediaStorageSOPClassUID: { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.2"] },
      MediaStorageSOPInstanceUID: { vr: "UI", Value: [String(over.SOPInstanceUID ?? "1.2.3.4.5.6.7")] },
    },
  };
  return d.data.datasetToDict(ds).write() as ArrayBuffer;
}

const FIXED_FOR = "1.2.3.4.5.100";
const MOVING_FOR = "1.2.3.4.5.200";

Deno.test("RAS->LPS conjugation negates exactly the x and y of a translation", () => {
  // A pure shift: R +10, A +20, S +30 in RAS is L -10, P -20, S +30 in LPS.
  const ras = [1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 30, 0, 0, 0, 1];
  const lps = rasToLpsMatrix(ras);
  assertAlmostEquals(lps[3], -10, 1e-12);
  assertAlmostEquals(lps[7], -20, 1e-12);
  assertAlmostEquals(lps[11], 30, 1e-12);
});

Deno.test("a rotation about the S axis keeps its angle but flips its handedness in x,y", () => {
  const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6);
  const ras = [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const lps = rasToLpsMatrix(ras);
  // Conjugating by diag(-1,-1,1) leaves the 2x2 block alone for a z-rotation...
  assertAlmostEquals(lps[0], c, 1e-12);
  assertAlmostEquals(lps[1], -s, 1e-12);
  assertAlmostEquals(lps[4], s, 1e-12);
  assertAlmostEquals(lps[5], c, 1e-12);
});

Deno.test("a rotation about R DOES change sign under the flip", () => {
  // This is the case that would go unnoticed: an x-rotation's off-diagonal terms flip.
  const c = Math.cos(Math.PI / 5), s = Math.sin(Math.PI / 5);
  const ras = [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, 1];
  const lps = rasToLpsMatrix(ras);
  assertAlmostEquals(lps[6], s, 1e-12);     // was -s in RAS
  assertAlmostEquals(lps[9], -s, 1e-12);    // was +s in RAS
});

Deno.test("the conjugation is its own inverse", () => {
  const m = [0.936, -0.287, 0.204, 11, 0.310, 0.943, -0.122, -7, -0.166, 0.180, 0.971, 23, 0, 0, 0, 1];
  const back = rasToLpsMatrix(rasToLpsMatrix(m));
  for (let i = 0; i < 16; i++) assertAlmostEquals(back[i], m[i], 1e-12);
});

Deno.test("a written registration carries both frames, fixed first and as the identity", async () => {
  const shift = [1, 0, 0, 5, 0, 1, 0, -10, 0, 0, 1, 200, 0, 0, 0, 1];
  const w = await writeDicomReg({
    referenceInstance: await referenceInstance(),
    fixed: { frameOfReferenceUID: FIXED_FOR, seriesInstanceUID: "1.2.3.4.5.6" },
    moving: [{ frameOfReferenceUID: MOVING_FOR, seriesInstanceUID: "9.9.9", matrixRAS: shift }],
    seriesDescription: "LNQ rigid",
  });
  assertEquals(w.sopClassUID, SPATIAL_REGISTRATION_SOP_CLASS);
  assertEquals(w.frameOfReferenceUID, FIXED_FOR);
  assertEquals(w.studyInstanceUID, "1.2.3.4.5");
  assertEquals(w.items.length, 2);
  assertEquals(w.items[0].frameOfReferenceUID, FIXED_FOR);
  assertEquals(w.items[0].matrixLPS, IDENTITY_4X4);
  assertEquals(w.items[1].frameOfReferenceUID, MOVING_FOR);
  // +5 R, -10 A becomes -5 L, +10 P.
  assertAlmostEquals(w.items[1].matrixLPS[3], -5, 1e-9);
  assertAlmostEquals(w.items[1].matrixLPS[7], 10, 1e-9);
  assertAlmostEquals(w.items[1].matrixLPS[11], 200, 1e-9);
});

Deno.test("the written bytes read back as a conformant REG object", async () => {
  const d = await getDcmjs();
  const ras = [1, 0, 0, 5, 0, 1, 0, -10, 0, 0, 1, 200, 0, 0, 0, 1];
  const w = await writeDicomReg({
    referenceInstance: await referenceInstance(),
    fixed: {
      frameOfReferenceUID: FIXED_FOR,
      seriesInstanceUID: "1.2.3.4.5.6",
      instances: [{ sopClassUID: "1.2.840.10008.5.1.4.1.1.2", sopInstanceUID: "1.2.3.4.5.6.7" }],
    },
    moving: [{ frameOfReferenceUID: MOVING_FOR, seriesInstanceUID: "9.9.9", matrixRAS: ras }],
  });
  const back = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(w.bytes.buffer as ArrayBuffer).dict,
  );
  assertEquals(back.Modality, "REG");
  assertEquals(back.SOPClassUID, SPATIAL_REGISTRATION_SOP_CLASS);
  // Identity is INHERITED from the reference, never invented.
  assertEquals(back.PatientID, "LNQ-1");
  assertEquals(back.StudyInstanceUID, "1.2.3.4.5");
  assertEquals(back.FrameOfReferenceUID, FIXED_FOR);

  const seq = back.RegistrationSequence;
  assertEquals(seq.length, 2);
  const mv = seq[1];
  assertEquals(mv.FrameOfReferenceUID, MOVING_FOR);
  const mat = mv.MatrixRegistrationSequence[0].MatrixSequence[0];
  assertEquals(mat.FrameOfReferenceTransformationMatrixType, "RIGID");
  assertEquals(mat.FrameOfReferenceTransformationMatrix.length, 16);
  assertAlmostEquals(Number(mat.FrameOfReferenceTransformationMatrix[3]), -5, 1e-6);
  assertAlmostEquals(Number(mat.FrameOfReferenceTransformationMatrix[11]), 200, 1e-6);
  // The fixed item points at the images so a reader can find them.
  assertEquals(seq[0].ReferencedSeriesSequence[0].SeriesInstanceUID, "1.2.3.4.5.6");
  assertEquals(
    seq[0].ReferencedSeriesSequence[0].ReferencedInstanceSequence[0].ReferencedSOPInstanceUID,
    "1.2.3.4.5.6.7",
  );
});

Deno.test("several moving frames can share one object", async () => {
  const w = await writeDicomReg({
    referenceInstance: await referenceInstance(),
    fixed: { frameOfReferenceUID: FIXED_FOR },
    moving: [
      { frameOfReferenceUID: "1.2.3.4.5.301", matrixRAS: IDENTITY_4X4 },
      { frameOfReferenceUID: "1.2.3.4.5.302", matrixRAS: IDENTITY_4X4, transformationType: "AFFINE" },
    ],
  });
  assertEquals(w.items.map((i) => i.frameOfReferenceUID), [FIXED_FOR, "1.2.3.4.5.301", "1.2.3.4.5.302"]);
  assertEquals(w.items[2].transformationType, "AFFINE");
});

Deno.test("a registration whose frames cannot be identified is refused, not written", async () => {
  const ref = await referenceInstance();
  await assertRejects(
    () => writeDicomReg({ referenceInstance: ref, fixed: { frameOfReferenceUID: "" }, moving: [{ frameOfReferenceUID: "1.2.3.4.5.200" }] }),
    Error,
    "fixed FrameOfReferenceUID",
  );
  await assertRejects(
    () => writeDicomReg({ referenceInstance: ref, fixed: { frameOfReferenceUID: FIXED_FOR }, moving: [] }),
    Error,
    "at least one moving frame",
  );
  await assertRejects(
    () => writeDicomReg({ referenceInstance: ref, fixed: { frameOfReferenceUID: FIXED_FOR }, moving: [{ frameOfReferenceUID: " " }] }),
    Error,
    "FrameOfReferenceUID for every registered series",
  );
  // A study with no StudyInstanceUID would put the object somewhere it can never be found.
  const noStudy = await referenceInstance({ StudyInstanceUID: "" });
  await assertRejects(
    () => writeDicomReg({
      referenceInstance: noStudy,
      fixed: { frameOfReferenceUID: FIXED_FOR },
      moving: [{ frameOfReferenceUID: MOVING_FOR }],
    }),
    Error,
    "StudyInstanceUID",
  );
});

Deno.test("a malformed matrix is refused", async () => {
  const ref = await referenceInstance();
  await assertRejects(
    () => writeDicomReg({
      referenceInstance: ref,
      fixed: { frameOfReferenceUID: FIXED_FOR },
      moving: [{ frameOfReferenceUID: MOVING_FOR, matrixRAS: [1, 0, 0, 0] }],
    }),
    Error,
    "16 values",
  );
});

Deno.test("a UID that is not digits-and-dots is refused rather than silently stripped", async () => {
  // "1.2.3.FOR.A" writes as "1.2.3.." and the object then names a frame that does not exist.
  // Nothing downstream reports that, which is exactly why it is caught here.
  const ref = await referenceInstance();
  await assertRejects(
    () => writeDicomReg({
      referenceInstance: ref,
      fixed: { frameOfReferenceUID: "1.2.3.FOR.CURRENT" },
      moving: [{ frameOfReferenceUID: MOVING_FOR }],
    }),
    Error,
    "not a valid DICOM UID",
  );
  await assertRejects(
    () => writeDicomReg({
      referenceInstance: ref,
      fixed: { frameOfReferenceUID: FIXED_FOR },
      moving: [{ frameOfReferenceUID: "1.2.3.4.5." }],
    }),
    Error,
    "not a valid DICOM UID",
  );
});
