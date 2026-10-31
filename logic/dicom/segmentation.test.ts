// T1: the DICOM SEG writer.
//
// The object is read BACK with dcmjs and checked attribute by attribute, and its bit-packed frames
// are unpacked and compared against the labelmap that went in - the only assertion that proves the
// voxels survived. The fixture is the validated 4x3x5 synthetic series
// (logic/readers/synthetic-dicom.ts), whose ijkToRAS is independently pinned by
// harness/dicom.browser.test.ts.
//
// The frame-order case is the one that matters most: for this fixture the Normalizer emits frames
// DESCENDING in z while reconstructSeries sorts ascending, so a writer that assumed either order
// would write the segmentation upside down and every test below would still pass except the ones
// that check which slice each frame landed on.
import dcmjs from "../../render/vendor/dcmjs/dcmjs.es.js";
import { assert, assertEquals } from "../../mrson/assert.ts";
import { makeDicomSeries, type SyntheticSeries } from "../readers/synthetic-dicom.ts";
import { frameSliceIndex, SEG_SOP_CLASS, writeDicomSeg } from "./segmentation.ts";

// deno-lint-ignore no-explicit-any
const d = dcmjs as any;

const FIXTURE_IJK_TO_RAS = [-0.5, 0, 0, 10, 0, -0.8, 0, 20, 0, 0, 2, 5, 0, 0, 0, 1];

function series(): SyntheticSeries {
  return makeDicomSeries(d, { uid: "1.2.826.0.1.3680043.8.498.77001" });
}

/** A labelmap with `fill` on the slices named, in mrson's C (k, j, i) order. */
function labelmap(
  dims: [number, number, number],
  slices: number[],
  label = 1,
  where: (x: number, y: number) => boolean = () => true,
): Uint8Array {
  const [nx, ny] = dims;
  const out = new Uint8Array(dims[0] * dims[1] * dims[2]);
  for (const k of slices) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) if (where(x, y)) out[k * nx * ny + y * nx + x] = label;
    }
  }
  return out;
}

/** Read the SEG back: naturalized dataset plus its frames unpacked to one byte per voxel. */
function readSeg(bytes: Uint8Array) {
  const dict = d.data.DicomMessage.readFile(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
  const ds = d.data.DicomMetaDictionary.naturalizeDataset(dict.dict);
  // dict.meta is keyed by tag, not by keyword, so it has to be naturalized like any other dataset.
  const meta = d.data.DicomMetaDictionary.naturalizeDataset(dict.meta);
  const rows = Number(ds.Rows), columns = Number(ds.Columns);
  const frames = Number(ds.NumberOfFrames);
  let packed = ds.PixelData;
  if (Array.isArray(packed)) packed = packed[0];
  const bits = new Uint8Array(packed as ArrayBuffer);
  const unpacked: Uint8Array[] = [];
  const perFrame = rows * columns;
  for (let f = 0; f < frames; f++) {
    const frame = new Uint8Array(perFrame);
    for (let p = 0; p < perFrame; p++) {
      const bit = f * perFrame + p;
      frame[p] = (bits[bit >> 3] >> (bit & 7)) & 1;
    }
    unpacked.push(frame);
  }
  const seq = (v: unknown) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  return { ds, frames: unpacked, rows, columns, seq, meta };
}

Deno.test("seg: a one-segment SEG round-trips its voxels", async () => {
  const src = series();
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: src.buffers,
    labelmap: labelmap(src.dims, [1, 2]),
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [{ labelValue: 1, name: "Kidney", color: [0.9, 0.2, 0.2] }],
    seriesDescription: "MRCOM Segmentation",
  });

  assertEquals(out.sopClassUID, SEG_SOP_CLASS);
  assertEquals(out.numberOfFrames, 2, "only the occupied slices are written");
  assertEquals(out.segments.length, 1);
  assertEquals(out.segments[0].voxels, 2 * src.dims[0] * src.dims[1]);
  assertEquals(out.empty, []);
  assertEquals(out.studyInstanceUID, src.studyInstanceUID);
  assertEquals(out.frameOfReferenceUID, src.frameOfReferenceUID, "the series' own frame of reference");
  assertEquals(out.notes, [], `unexpected notes: ${out.notes.join(" | ")}`);

  const { ds, frames, rows, columns, seq } = readSeg(out.bytes);
  assertEquals(ds.SOPClassUID, SEG_SOP_CLASS);
  assertEquals(ds.Modality, "SEG");
  assertEquals(ds.SegmentationType, "BINARY");
  assertEquals([Number(ds.BitsAllocated), Number(ds.BitsStored), Number(ds.HighBit)], [1, 1, 0]);
  assertEquals(ds.PhotometricInterpretation, "MONOCHROME2");
  assertEquals([rows, columns], [src.dims[1], src.dims[0]]);
  assertEquals(frames.length, 2);
  // Every written frame is full, because the labelmap slices were.
  for (const frame of frames) assertEquals([...new Set(frame)], [1], "a written frame is all-on");

  const segment = seq(ds.SegmentSequence)[0];
  assertEquals(segment.SegmentLabel, "Kidney");
  assertEquals(Number(segment.SegmentNumber), 1);
  assertEquals(segment.SegmentAlgorithmType, "MANUAL");
  assertEquals(seq(segment.SegmentedPropertyCategoryCodeSequence)[0].CodingSchemeDesignator, "SCT");
  assert(
    Array.isArray(segment.RecommendedDisplayCIELabValue) &&
      segment.RecommendedDisplayCIELabValue.length === 3,
    "a CIELab colour triple is written",
  );
  // Red: L* well below mid, a* well above it. The exact values come from dcmjs's own conversion.
  const [L, a] = segment.RecommendedDisplayCIELabValue.map(Number);
  assert(L < 40000 && a > 40000, `red should land low-L high-a, got ${L}/${a}`);
});

Deno.test("seg: frames are matched to slices geometrically, not by order", async () => {
  const src = series();
  // One slice only, deliberately NOT the middle: if frame order were assumed rather than computed,
  // the written frame's position would be the mirror slice (k = 1 instead of k = 3).
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: src.buffers,
    labelmap: labelmap(src.dims, [3]),
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [{ labelValue: 1, name: "One" }],
  });
  assertEquals(out.numberOfFrames, 1);

  const { ds, seq } = readSeg(out.bytes);
  const group = seq(ds.PerFrameFunctionalGroupsSequence)[0];
  const ipp = seq(group.PlanePositionSequence)[0].ImagePositionPatient.map(Number);
  // k = 3 of the fixture is z = 5 + 3 * 2 = 11 in LPS.
  assertEquals(ipp[2], 11, "the written frame is the slice that was painted");
  // And the frame says which instance it derives from, which must be that slice's instance.
  const derivation = seq(group.DerivationImageSequence)[0];
  const sourceImage = seq(derivation.SourceImageSequence)[0];
  assertEquals(sourceImage.ReferencedSOPInstanceUID, src.sopInstanceUIDs[3]);
  assertEquals(
    seq(sourceImage.PurposeOfReferenceCodeSequence)[0].CodeValue,
    "121322",
    "source image for image processing operation",
  );
  assertEquals(seq(derivation.DerivationCodeSequence)[0].CodeValue, "113076", "Segmentation");
  // The fixture's Normalizer order is descending in z, so this is frame 2 of 5 in the SOURCE
  // series' frame numbering - the point of mapping rather than indexing.
  assertEquals(Number(seq(group.SegmentIdentificationSequence)[0].ReferencedSegmentNumber), 1);
});

Deno.test("seg: several segments each get their own frames", async () => {
  const src = series();
  const [nx, ny, nz] = src.dims;
  const map = new Uint8Array(nx * ny * nz);
  // segment 1 on slices 0-1, segment 2 on slice 4, and they do not overlap
  for (const k of [0, 1]) map.fill(1, k * nx * ny, (k + 1) * nx * ny);
  map.fill(2, 4 * nx * ny, 5 * nx * ny);
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: src.buffers,
    labelmap: map,
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [
      { labelValue: 1, name: "Left", color: [0.2, 0.7, 0.3] },
      { labelValue: 2, name: "Right", color: [0.3, 0.4, 0.9] },
    ],
  });
  assertEquals(out.numberOfFrames, 3, "2 frames for the first segment, 1 for the second");
  assertEquals(out.segments.map((s) => [s.name, s.frames, s.voxels]), [
    ["Left", 2, 2 * nx * ny],
    ["Right", 1, nx * ny],
  ]);

  const { ds, frames, seq } = readSeg(out.bytes);
  assertEquals(seq(ds.SegmentSequence).map((s: { SegmentLabel: string }) => s.SegmentLabel), [
    "Left",
    "Right",
  ]);
  assertEquals(frames.length, 3);
  // Frames are grouped by segment, and each one says which segment it belongs to.
  const owners = seq(ds.PerFrameFunctionalGroupsSequence).map((
    g: { SegmentIdentificationSequence: unknown },
  ) => Number(seq(g.SegmentIdentificationSequence)[0].ReferencedSegmentNumber));
  assertEquals(owners, [1, 1, 2]);
});

Deno.test("seg: a partial mask writes exactly the painted voxels", async () => {
  const src = series();
  const [nx, ny] = src.dims;
  // A single voxel, so nothing can hide a transposed row/column mapping.
  const map = new Uint8Array(nx * ny * src.dims[2]);
  const x = 3, y = 1, k = 2;
  map[k * nx * ny + y * nx + x] = 1;
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: src.buffers,
    labelmap: map,
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [{ labelValue: 1, name: "Dot" }],
  });
  assertEquals(out.segments[0].voxels, 1);
  const { frames, columns } = readSeg(out.bytes);
  assertEquals(frames.length, 1);
  const on = [...frames[0]].map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  assertEquals(on, [y * columns + x], "the one voxel is at the same row/column in the frame");
});

Deno.test("seg: empty segments are reported, not written", async () => {
  const src = series();
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: src.buffers,
    labelmap: labelmap(src.dims, [0]),
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [
      { labelValue: 1, name: "Painted" },
      { labelValue: 7, name: "Never touched" },
    ],
  });
  assertEquals(out.empty, [{ labelValue: 7, name: "Never touched" }]);
  assertEquals(out.segments.map((s) => s.name), ["Painted"]);
  assert(out.notes.some((n) => n.includes("Never touched")), out.notes.join(" | "));
  // SegmentNumber is 1-based and contiguous: skipping a segment must not leave a gap.
  const { ds, seq } = readSeg(out.bytes);
  assertEquals(seq(ds.SegmentSequence).map((s: { SegmentNumber: number }) => Number(s.SegmentNumber)), [1]);
});

Deno.test("seg: the output is Explicit VR Little Endian even from an implicit-VR source", async () => {
  // DerivedDataset copies the reference's _meta, so an implicit-VR series would otherwise produce
  // an implicit-VR SEG (docs/MRCOM-PLAN.md section 4, finding 5).
  const src = makeDicomSeries(d, {
    uid: "1.2.826.0.1.3680043.8.498.77002",
    transferSyntaxUID: "1.2.840.10008.1.2",
  });
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: src.buffers,
    labelmap: labelmap(src.dims, [0]),
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [{ labelValue: 1, name: "Implicit source" }],
  });
  const { meta, ds } = readSeg(out.bytes);
  assertEquals(meta.TransferSyntaxUID, "1.2.840.10008.1.2.1");
  assertEquals(meta.MediaStorageSOPClassUID, SEG_SOP_CLASS);
  assertEquals(meta.MediaStorageSOPInstanceUID, ds.SOPInstanceUID);
});

Deno.test("seg: a series with no frame of reference gets one, and says so", async () => {
  const src = series();
  // Strip FrameOfReferenceUID the way a real legacy series lacks it.
  const stripped = src.buffers.map((buffer) => {
    const dict = d.data.DicomMessage.readFile(buffer);
    delete dict.dict["00200052"];
    return dict.write();
  });
  const out = await writeDicomSeg({
    dcmjs: d,
    sourceInstances: stripped,
    labelmap: labelmap(src.dims, [0]),
    dims: src.dims,
    ijkToRAS: src.ijkToRAS,
    segments: [{ labelValue: 1, name: "No FOR" }],
  });
  assert(out.frameOfReferenceUID.length > 0, "a frame of reference was minted");
  assert(
    out.notes.some((n) => n.includes("no FrameOfReferenceUID") && n.includes(out.frameOfReferenceUID)),
    out.notes.join(" | "),
  );
  const { ds } = readSeg(out.bytes);
  assertEquals(ds.FrameOfReferenceUID, out.frameOfReferenceUID);
});

Deno.test("seg: a mismatched labelmap is refused, with the numbers", async () => {
  const src = series();
  const refusal = async (body: () => Promise<unknown>) => {
    try {
      await body();
    } catch (error) {
      return String((error as Error).message);
    }
    throw new Error("expected a refusal");
  };

  const wrongSize = await refusal(() =>
    writeDicomSeg({
      dcmjs: d,
      sourceInstances: src.buffers,
      labelmap: new Uint8Array(7),
      dims: src.dims,
      ijkToRAS: src.ijkToRAS,
      segments: [{ labelValue: 1, name: "x" }],
    })
  );
  assert(wrongSize.includes("7 voxels") && wrongSize.includes("4x3x5"), wrongSize);

  // Right voxel count, wrong shape: the series is 4x3, this claims 3x4.
  const transposed = await refusal(() =>
    writeDicomSeg({
      dcmjs: d,
      sourceInstances: src.buffers,
      labelmap: new Uint8Array(60),
      dims: [3, 4, 5],
      ijkToRAS: src.ijkToRAS,
      segments: [{ labelValue: 1, name: "x" }],
    })
  );
  assert(transposed.includes("was not made on this series"), transposed);

  // A geometry that puts no frame on a slice: the series and the labelmap are unrelated.
  const elsewhere = await refusal(() =>
    writeDicomSeg({
      dcmjs: d,
      sourceInstances: src.buffers,
      labelmap: labelmap(src.dims, [0]),
      dims: src.dims,
      ijkToRAS: [-0.5, 0, 0, 999, 0, -0.8, 0, 20, 0, 0, 2, 5, 0, 0, 0, 1], // shifted in plane
      segments: [{ labelValue: 1, name: "x" }],
    })
  );
  assert(elsewhere.includes("do not describe the same volume"), elsewhere);

  const noSource = await refusal(() =>
    writeDicomSeg({
      dcmjs: d,
      sourceInstances: [],
      labelmap: labelmap(src.dims, [0]),
      dims: src.dims,
      ijkToRAS: src.ijkToRAS,
      segments: [{ labelValue: 1, name: "x" }],
    })
  );
  assert(noSource.includes("not only their UIDs"), noSource);

  const allEmpty = await refusal(() =>
    writeDicomSeg({
      dcmjs: d,
      sourceInstances: src.buffers,
      labelmap: new Uint8Array(60),
      dims: src.dims,
      ijkToRAS: src.ijkToRAS,
      segments: [{ labelValue: 1, name: "Nothing" }],
    })
  );
  assert(allEmpty.includes("nothing to write"), allEmpty);

  const automatic = await refusal(() =>
    writeDicomSeg({
      dcmjs: d,
      sourceInstances: src.buffers,
      labelmap: labelmap(src.dims, [0]),
      dims: src.dims,
      ijkToRAS: src.ijkToRAS,
      segments: [{ labelValue: 1, name: "Auto", algorithmType: "AUTOMATIC" }],
    })
  );
  assert(automatic.includes("SegmentAlgorithmName"), automatic);
});

Deno.test("seg: frameSliceIndex projects onto the slice axis", () => {
  // The fixture: origin RAS (10, 20, 5), 2 mm steps along +z, 5 slices.
  assertEquals(frameSliceIndex([-10, -20, 5], FIXTURE_IJK_TO_RAS, 5)?.k, 0);
  assertEquals(frameSliceIndex([-10, -20, 11], FIXTURE_IJK_TO_RAS, 5)?.k, 3);
  assertEquals(frameSliceIndex([-10, -20, 13], FIXTURE_IJK_TO_RAS, 5)?.k, 4);
  // An in-plane offset is a genuine mismatch, not something to project away: the slice axis agrees
  // but the frame is not where this grid's voxel (0, 0, k) is.
  assertEquals(frameSliceIndex([99, 99, 9], FIXTURE_IJK_TO_RAS, 5), null);
  // Outside the volume, and between slices by more than the tolerance.
  assertEquals(frameSliceIndex([-10, -20, 15], FIXTURE_IJK_TO_RAS, 5), null);
  assertEquals(frameSliceIndex([-10, -20, 3], FIXTURE_IJK_TO_RAS, 5), null);
  assertEquals(frameSliceIndex([-10, -20, 8], FIXTURE_IJK_TO_RAS, 5), null, "1 mm off a 2 mm grid");
  // A degenerate slice axis cannot place anything.
  assertEquals(frameSliceIndex([0, 0, 0], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 5), null);
});
