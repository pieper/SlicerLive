// Write a DICOM Segmentation that lives on ITS OWN grid, not on the source images' grid.
//
// logic/dicom/segmentation.ts derives every frame's position from a source instance, which is the
// right thing when the labelmap was painted on those images. It is the wrong thing for a
// segmentation computed at a different resolution: a 3 mm model result upsampled to a 2.5 mm CT is
// eleven times the bytes and not one bit more information, and snapping its frames to the nearest
// CT slice introduces a geometric error of up to half a slice.
//
// DICOM has always allowed this. A Segmentation is a multi-frame image with its own
// PixelMeasuresSequence and its own per-frame PlanePositionSequence; nothing requires those to
// coincide with the source. What ties it to the source is the shared FrameOfReferenceUID plus
// ReferencedSeriesSequence, and that is what makes other viewers place it correctly.
//
// Conformance notes, because each of these is a way to produce a file that looks fine and loads
// wrong somewhere else:
//   * BitsAllocated 1 and a BINARY SegmentationType, with PixelData packed LITTLE-ENDIAN bit order
//     (bit 0 of each byte is the first pixel) and padded to a whole byte ACROSS ALL FRAMES, which
//     is what PS3.5 8.1.1 says and what dcmqi and Slicer assume.
//   * A DimensionOrganizationSequence with index pointers for segment and position, or some
//     readers will not order the frames.
//   * SegmentedPropertyCategory/Type code sequences on every segment: they are Type 1.
//   * Frames are emitted segment-major, slice-ascending, and DimensionIndexValues say so.
//
// DOM-free: bytes out, dcmjs injected or loaded, same as its sibling.

import { type Dcmjs, getDcmjs } from "../mrcom/dcmjs.ts";
import { type Provenance, provenanceAttributes } from "./annotator.ts";
import { type CodeTuple, DEFAULT_CATEGORY, DEFAULT_TYPE, SEG_SOP_CLASS, type SegmentSpec } from "./segmentation.ts";

export interface WriteSegOnGridOptions {
  /** One Part 10 instance of the series this segments, for patient/study identity and the UIDs. */
  referenceInstance: ArrayBuffer;
  /** Every source SOP instance, so the object can point at what it was derived from. */
  sourceSopInstanceUIDs?: string[];
  sourceSopClassUID?: string;
  sourceSeriesInstanceUID?: string;

  /** The labelmap on its OWN grid: C order (k, j, i), one byte per voxel. */
  labelmap: Uint8Array;
  /** [nx, ny, nz] of that grid. */
  dims: [number, number, number];
  /** Voxel size in mm along i, j, k. */
  spacing: [number, number, number];
  /** LPS position of voxel (0,0,0). */
  originLPS: [number, number, number];
  /** Direction cosines of increasing COLUMN (i) and increasing ROW (j), in LPS — i.e. exactly
   *  ImageOrientationPatient. The slice direction is their cross product. */
  orientationLPS: number[];

  segments: SegmentSpec[];
  /** Must be the frame of reference the labelmap's coordinates are in. */
  frameOfReferenceUID: string;

  seriesDescription?: string;
  seriesNumber?: number;
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  instanceNumber?: number;
  contentLabel?: string;
  contentDescription?: string;
  contentCreatorName?: string;
  provenance?: Provenance;
  manufacturer?: string;
  manufacturerModelName?: string;
  dcmjs?: Dcmjs;
}

export interface WrittenSegOnGrid {
  bytes: Uint8Array;
  sopClassUID: string;
  sopInstanceUID: string;
  seriesInstanceUID: string;
  studyInstanceUID: string;
  frameOfReferenceUID: string;
  numberOfFrames: number;
  /** Per segment, as written. */
  segments: { segmentNumber: number; labelValue: number; name: string; frames: number; voxels: number }[];
  /** Segments that held no voxels and so were not written. */
  emptySegments: string[];
}

const codeSeq = (c: CodeTuple) => ({ CodeValue: c.value, CodingSchemeDesignator: c.scheme, CodeMeaning: c.meaning });

function cielab(dcmjs: Dcmjs, color: number[] | undefined): number[] {
  const rgb = color && color.length >= 3 ? color.slice(0, 3) : [0.5, 0.5, 0.5];
  const unit = rgb.some((c) => c > 1.0001) ? rgb.map((c) => c / 255) : rgb;
  const lab = (dcmjs.data as unknown as { Colors?: { rgb2DICOMLAB?(r: number[]): number[] } })
    .Colors?.rgb2DICOMLAB?.(unit);
  if (!lab || lab.length < 3 || lab.some((v) => !Number.isFinite(v))) return [32896, 32896, 32896];
  return lab.map((v) => Math.max(0, Math.min(65535, Math.round(v))));
}

const UID_RE = /^(?!.{65})\d+(\.\d+)*$/;

/** Write a Segmentation on an arbitrary grid in the source's frame of reference. */
export async function writeDicomSegOnGrid(o: WriteSegOnGridOptions): Promise<WrittenSegOnGrid> {
  const dcmjs = o.dcmjs ?? await getDcmjs();
  const { DicomMessage, DicomMetaDictionary } = dcmjs.data;
  const ref = DicomMetaDictionary.naturalizeDataset(DicomMessage.readFile(o.referenceInstance).dict);

  const studyInstanceUID = String(ref.StudyInstanceUID ?? "").trim();
  if (!UID_RE.test(studyInstanceUID)) throw new Error("reference instance has no usable StudyInstanceUID");
  const forUid = String(o.frameOfReferenceUID ?? "").trim();
  if (!UID_RE.test(forUid)) throw new Error(`frameOfReferenceUID is not a valid DICOM UID: ${JSON.stringify(o.frameOfReferenceUID)}`);

  const [nx, ny, nz] = o.dims;
  if (o.labelmap.length !== nx * ny * nz) {
    throw new Error(`labelmap is ${o.labelmap.length} voxels, expected ${nx * ny * nz}`);
  }
  if (o.orientationLPS.length !== 6) throw new Error("orientationLPS must be 6 direction cosines");
  const col = o.orientationLPS.slice(0, 3);
  const row = o.orientationLPS.slice(3, 6);
  const nrm = [
    col[1] * row[2] - col[2] * row[1],
    col[2] * row[0] - col[0] * row[2],
    col[0] * row[1] - col[1] * row[0],
  ];

  // Which slices each segment occupies. Only those frames are written -- a segment that spans
  // forty slices has no business carrying three hundred empty ones.
  const perSlice = new Map<number, number[]>();
  const voxels = new Map<number, number>();
  const area = nx * ny;
  for (const spec of o.segments) perSlice.set(spec.labelValue, []);
  for (let k = 0; k < nz; k++) {
    const base = k * area;
    const seen = new Set<number>();
    for (let i = 0; i < area; i++) {
      const v = o.labelmap[base + i];
      if (!v) continue;
      seen.add(v);
      voxels.set(v, (voxels.get(v) ?? 0) + 1);
    }
    for (const v of seen) perSlice.get(v)?.push(k);
  }

  const used = o.segments.filter((s) => (perSlice.get(s.labelValue)?.length ?? 0) > 0);
  const emptySegments = o.segments.filter((s) => !used.includes(s)).map((s) => s.name);
  if (used.length === 0) throw new Error("no segment holds any voxels");

  // Segment-major, slice-ascending. The DimensionIndexValues below declare exactly this order.
  const frames: { segIndex: number; k: number }[] = [];
  used.forEach((s, si) => {
    for (const k of perSlice.get(s.labelValue)!) frames.push({ segIndex: si, k });
  });

  // PS3.5 8.1.1: a single bit stream across ALL frames, LSB first, padded to a whole byte at the
  // END -- not per frame. Packing each frame to its own byte boundary is the classic way to
  // produce a SEG that one reader shows correctly and another shows sheared.
  const totalBits = frames.length * area;
  const packed = new Uint8Array((totalBits + 7) >> 3);
  let bit = 0;
  for (const f of frames) {
    const label = used[f.segIndex].labelValue;
    const base = f.k * area;
    for (let i = 0; i < area; i++, bit++) {
      if (o.labelmap[base + i] === label) packed[bit >> 3] |= 1 << (bit & 7);
    }
  }

  const now = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const dimUID = DicomMetaDictionary.uid();

  const ds: Record<string, unknown> = {
    PatientName: ref.PatientName ?? "",
    PatientID: ref.PatientID ?? "",
    PatientBirthDate: ref.PatientBirthDate ?? "",
    PatientSex: ref.PatientSex ?? "",
    StudyInstanceUID: studyInstanceUID,
    StudyID: ref.StudyID ?? "",
    StudyDate: ref.StudyDate ?? "",
    StudyTime: ref.StudyTime ?? "",
    AccessionNumber: ref.AccessionNumber ?? "",
    ReferringPhysicianName: ref.ReferringPhysicianName ?? "",

    SOPClassUID: SEG_SOP_CLASS,
    SOPInstanceUID: o.sopInstanceUID ?? DicomMetaDictionary.uid(),
    SeriesInstanceUID: o.seriesInstanceUID ?? DicomMetaDictionary.uid(),
    Modality: "SEG",
    SeriesNumber: o.seriesNumber ?? 700,
    InstanceNumber: o.instanceNumber ?? 1,
    SeriesDescription: o.seriesDescription ?? "Segmentation",
    SeriesDate: date, SeriesTime: time,
    ContentDate: date, ContentTime: time,
    InstanceCreationDate: date, InstanceCreationTime: time,

    ImageType: ["DERIVED", "PRIMARY"],
    FrameOfReferenceUID: forUid,
    PositionReferenceIndicator: "",

    SegmentationType: "BINARY",
    ContentLabel: (o.contentLabel ?? "SEGMENTATION").toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 16),
    ContentDescription: o.contentDescription ?? "",
    ContentCreatorName: o.contentCreatorName ?? "",

    Rows: ny,
    Columns: nx,
    NumberOfFrames: frames.length,
    SamplesPerPixel: 1,
    PhotometricInterpretation: "MONOCHROME2",
    PixelRepresentation: 0,
    BitsAllocated: 1,
    BitsStored: 1,
    HighBit: 0,
    LossyImageCompression: "00",
    PixelData: packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength),

    DimensionOrganizationSequence: [{ DimensionOrganizationUID: dimUID }],
    // Without these, some readers will not sort the frames at all.
    DimensionIndexSequence: [
      { DimensionOrganizationUID: dimUID, DimensionIndexPointer: "(0062,000B)", FunctionalGroupPointer: "(0062,000A)", DimensionDescriptionLabel: "Segment Number" },
      { DimensionOrganizationUID: dimUID, DimensionIndexPointer: "(0020,0032)", FunctionalGroupPointer: "(0020,9113)", DimensionDescriptionLabel: "Image Position Patient" },
    ],

    SharedFunctionalGroupsSequence: [{
      PlaneOrientationSequence: [{ ImageOrientationPatient: o.orientationLPS.map((v) => Number(v.toFixed(9))) }],
      PixelMeasuresSequence: [{
        // PixelSpacing is (between ROWS, between COLUMNS) = (j, i).
        PixelSpacing: [Number(o.spacing[1].toFixed(9)), Number(o.spacing[0].toFixed(9))],
        SliceThickness: Number(o.spacing[2].toFixed(9)),
        SpacingBetweenSlices: Number(o.spacing[2].toFixed(9)),
      }],
    }],

    PerFrameFunctionalGroupsSequence: frames.map((f, idx) => {
      const pos = [0, 1, 2].map((a) => o.originLPS[a] + nrm[a] * (f.k * o.spacing[2]));
      return {
        FrameContentSequence: [{
          DimensionIndexValues: [f.segIndex + 1, idx + 1],
          StackID: "1",
          InStackPositionNumber: f.k + 1,
        }],
        PlanePositionSequence: [{ ImagePositionPatient: pos.map((v) => Number(v.toFixed(9))) }],
        SegmentIdentificationSequence: [{ ReferencedSegmentNumber: f.segIndex + 1 }],
      };
    }),

    SegmentSequence: used.map((s, si) => ({
      SegmentNumber: si + 1,
      SegmentLabel: s.name,
      SegmentDescription: s.name,
      SegmentAlgorithmType: s.algorithmType ?? "AUTOMATIC",
      ...(s.algorithmType === "MANUAL" ? {} : { SegmentAlgorithmName: s.algorithmName ?? "SlicerLive" }),
      SegmentedPropertyCategoryCodeSequence: [codeSeq(s.category ?? DEFAULT_CATEGORY)],
      SegmentedPropertyTypeCodeSequence: [codeSeq(s.type ?? DEFAULT_TYPE)],
      RecommendedDisplayCIELabValue: cielab(dcmjs, s.color),
    })),

    Manufacturer: o.manufacturer ?? "SlicerLive",
    ManufacturerModelName: o.manufacturerModelName ?? "SlicerLive segmentation",
    SoftwareVersions: "SlicerLive",
    DeviceSerialNumber: "0",
    ...(o.provenance ? provenanceAttributes(o.provenance) : {}),
  };

  if (o.sourceSeriesInstanceUID && UID_RE.test(o.sourceSeriesInstanceUID)) {
    ds.ReferencedSeriesSequence = [{
      SeriesInstanceUID: o.sourceSeriesInstanceUID,
      ReferencedInstanceSequence: (o.sourceSopInstanceUIDs ?? [])
        .filter((u) => UID_RE.test(u))
        .map((u) => ({
          ReferencedSOPClassUID: o.sourceSopClassUID ?? "1.2.840.10008.5.1.4.1.1.2",
          ReferencedSOPInstanceUID: u,
        })),
    }];
  }

  (ds as Record<string, unknown>)._meta = {
    TransferSyntaxUID: { vr: "UI", Value: ["1.2.840.10008.1.2.1"] },
    MediaStorageSOPClassUID: { vr: "UI", Value: [SEG_SOP_CLASS] },
    MediaStorageSOPInstanceUID: { vr: "UI", Value: [String(ds.SOPInstanceUID)] },
    ImplementationClassUID: { vr: "UI", Value: [DicomMetaDictionary.uid()] },
    ImplementationVersionName: { vr: "SH", Value: ["SlicerLive"] },
  };
  // BitsAllocated is 1, so PixelData is OB; dcmjs guesses "ox" from the dictionary otherwise.
  (ds as Record<string, unknown>)._vrMap = { PixelData: "OB" };

  const bytes = new Uint8Array(dcmjs.data.datasetToDict(ds).write() as ArrayBuffer);
  return {
    bytes,
    sopClassUID: SEG_SOP_CLASS,
    sopInstanceUID: ds.SOPInstanceUID as string,
    seriesInstanceUID: ds.SeriesInstanceUID as string,
    studyInstanceUID,
    frameOfReferenceUID: forUid,
    numberOfFrames: frames.length,
    segments: used.map((s, si) => ({
      segmentNumber: si + 1,
      labelValue: s.labelValue,
      name: s.name,
      frames: perSlice.get(s.labelValue)!.length,
      voxels: voxels.get(s.labelValue) ?? 0,
    })),
    emptySegments,
  };
}
