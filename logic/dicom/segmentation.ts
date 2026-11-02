// Writing a conformant DICOM SEG from a SlicerLive segmentation.
//
// This is where MRCOM puts BINARY segmentation bulk (docs/MRCOM-SCENE-BUNDLE.md section 7.2): in a
// standard Segmentation Storage object that references its source images, not in a private tag. The
// point is that Slicer, OHIF, dcmqi and any PACS read it without knowing MRCOM exists - so a scene
// saved from the browser opens in Slicer's Segmentations module as segments, not as an opaque blob.
//
// The object is built with dcmjs's own `derivations.Segmentation` over a `Normalizer`-produced
// multiframe, i.e. the path dcmjs itself tests and the Cornerstone adapters use, rather than a
// hand-assembled dataset. What this module adds is the part that is specific to us:
//
//   - the SOURCE INSTANCES have to be supplied, not just their UIDs. A SEG's per-frame groups carry
//     each frame's PlanePositionSequence and its DerivationImageSequence pointing at the instance it
//     came from; neither can be invented from a UID list.
//   - frame order is NOT assumed. The Normalizer sorts frames its own way (for the validated
//     fixture it comes out DESCENDING in z, the reverse of reconstructSeries' ascending sort), so
//     every frame is matched to a labelmap slice GEOMETRICALLY, through its ImagePositionPatient and
//     the reconstruction's ijkToRAS. Assuming either order silently flips the segmentation in z,
//     which is the kind of bug that looks like a rendering problem for a week.
//   - only frames a segment actually occupies are written, which is both conformant and what keeps
//     a one-organ segmentation of a 500-slice series small.
//
// DOM-free: bytes in, bytes out, dcmjs injected or loaded by logic/mrcom/dcmjs.ts.

import { type Dcmjs, getDcmjs } from "../mrcom/dcmjs.ts";
import { type Provenance, provenanceAttributes } from "./annotator.ts";

/** SOP Class UID of Segmentation Storage. */
export const SEG_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.66.4";

/** A coded concept: the (scheme, value, meaning) triple DICOM states everywhere. */
export interface CodeTuple {
  /** CodingSchemeDesignator, e.g. "SCT", "DCM", "99MRCOM". */
  scheme: string;
  /** CodeValue. SH/16 - human text belongs in `meaning`, never here. */
  value: string;
  /** CodeMeaning. LO/64. */
  meaning: string;
}

/**
 * The default category and type, used when a segment carries no terminology.
 *
 * SCT 85756007 "Tissue" is what Slicer's own Segment Editor assigns to a segment the user never
 * gave a terminology to, and a SEG without these sequences is not readable - they are Type 1 inside
 * SegmentSequence. Being honest that the type is unspecified beats inventing an anatomy code.
 */
export const DEFAULT_CATEGORY: CodeTuple = {
  scheme: "SCT",
  value: "85756007",
  meaning: "Tissue",
};
export const DEFAULT_TYPE: CodeTuple = DEFAULT_CATEGORY;

export interface SegmentSpec {
  /** The value this segment has in the labelmap. */
  labelValue: number;
  /** SegmentLabel. */
  name: string;
  /** RGB, each component 0..1 - the range mrson segments use. */
  color?: number[];
  category?: CodeTuple;
  type?: CodeTuple;
  /** SegmentAlgorithmType. Default MANUAL, which is what hand painting is. */
  algorithmType?: "MANUAL" | "AUTOMATIC" | "SEMIAUTOMATIC";
  /** Required by DICOM when the algorithm type is AUTOMATIC or SEMIAUTOMATIC. */
  algorithmName?: string;
}

export interface WriteSegOptions {
  /** The source series' Part 10 bytes. Any order: they are sorted by the Normalizer. */
  sourceInstances: ArrayBuffer[];
  /** The labelmap: C order (k, j, i), one byte per voxel, holding segment label values. */
  labelmap: Uint8Array;
  /** [nx, ny, nz] - mrson's dims order, matching the labelmap. */
  dims: [number, number, number];
  /** The reconstruction's row-major 4x4 ijk->RAS. Frames are matched to k through this. */
  ijkToRAS: number[];
  segments: SegmentSpec[];
  seriesDescription?: string;
  seriesNumber?: number;
  /** Put this object in an existing derived series (one derived series per scene save). */
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  /** InstanceNumber, for several SEG objects sharing one derived series. Default 1. */
  instanceNumber?: number;
  contentCreatorName?: string;
  /**
   * Who made this, which cohort it belongs to, and what wrote it. Stamped into standard DICOM
   * attributes (logic/dicom/annotator.ts), because ground truth that several experts contribute
   * to has to say who contributed what.
   */
  provenance?: Provenance;
  contentLabel?: string;
  contentDescription?: string;
  /** For the SC Equipment-style identification on the object. */
  manufacturer?: string;
  manufacturerModelName?: string;
  softwareVersions?: string;
  /** Use this dcmjs rather than the ambient one. */
  dcmjs?: Dcmjs;
}

export interface WrittenSegSegment {
  /** 1-based SegmentNumber as written. */
  segmentNumber: number;
  labelValue: number;
  name: string;
  /** How many frames this segment occupies. */
  frames: number;
  /** How many voxels carry this label. */
  voxels: number;
}

export interface WrittenSeg {
  bytes: Uint8Array;
  sopClassUID: string;
  sopInstanceUID: string;
  seriesInstanceUID: string;
  studyInstanceUID: string;
  frameOfReferenceUID: string;
  /** Total frames across all segments. */
  numberOfFrames: number;
  segments: WrittenSegSegment[];
  /** The referenced source instances, in the frame order the object uses. */
  referencedInstances: string[];
  /** Segments that were asked for but hold no voxels, so were not written. */
  empty: { labelValue: number; name: string }[];
  /** Anything a reader should know: a minted frame of reference, a coerced value. */
  notes: string[];
}

// deno-lint-ignore no-explicit-any
type Any = any;

const asNumbers = (v: unknown): number[] =>
  (Array.isArray(v) ? v : [v]).map((x) => Number(x)).filter((x) => Number.isFinite(x));

/** LPS (what DICOM stores) -> RAS (what mrson uses). */
const lpsToRas = (p: number[]): number[] => [-p[0], -p[1], p[2]];

/**
 * Which k of the labelmap a frame at this patient position belongs to.
 *
 * The k column of ijkToRAS is the slice step, so projecting the frame's position onto it and
 * dividing by its squared length gives the slice index directly - no matrix inverse, and it works
 * for any orientation. The index is then VERIFIED rather than trusted: the position ijkToRAS
 * predicts for voxel (0, 0, k) has to be the position the frame actually claims. That catches both
 * a frame between slices and a series that shares the slice axis but sits somewhere else in plane,
 * either of which means the labelmap and the series do not describe the same volume.
 *
 * @param imagePositionPatient the frame's ImagePositionPatient, in LPS as DICOM stores it
 * @param ijkToRAS the reconstruction's row-major 4x4
 * @param nz how many slices the labelmap has
 * @param tolerance how far off, in mm, is still the same voxel
 * @returns the slice index and how far off it was, or null when the frame is not on this grid
 */
export function frameSliceIndex(
  imagePositionPatient: number[],
  ijkToRAS: number[],
  nz: number,
  tolerance = 0.5,
): { k: number; residual: number } | null {
  const ras = lpsToRas(imagePositionPatient);
  const origin = [ijkToRAS[3], ijkToRAS[7], ijkToRAS[11]];
  const step = [ijkToRAS[2], ijkToRAS[6], ijkToRAS[10]];
  const len2 = step[0] * step[0] + step[1] * step[1] + step[2] * step[2];
  if (!(len2 > 0)) return null;
  const d = [ras[0] - origin[0], ras[1] - origin[1], ras[2] - origin[2]];
  const k = Math.round((d[0] * step[0] + d[1] * step[1] + d[2] * step[2]) / len2);
  if (k < 0 || k >= nz) return null;
  const residual = Math.hypot(
    d[0] - k * step[0],
    d[1] - k * step[1],
    d[2] - k * step[2],
  );
  if (residual > tolerance) return null;
  return { k, residual };
}

/** RGB 0..1 -> RecommendedDisplayCIELabValue, the 16-bit unsigned triple DICOM wants. */
function cielab(dcmjs: Dcmjs, color: number[] | undefined): number[] {
  const rgb = color && color.length >= 3 ? color.slice(0, 3) : [0.5, 0.5, 0.5];
  // mrson colours are 0..1; a caller passing 0..255 is a real mistake worth absorbing rather than
  // writing a saturated colour.
  const unit = rgb.some((c) => c > 1.0001) ? rgb.map((c) => c / 255) : rgb;
  const colors = (dcmjs.data as unknown as {
    Colors?: { rgb2DICOMLAB?(rgb: number[]): number[] };
  }).Colors;
  const lab = colors?.rgb2DICOMLAB?.(unit);
  if (!lab || lab.length < 3 || lab.some((v) => !Number.isFinite(v))) return [32896, 32896, 32896];
  return lab.map((v) => Math.max(0, Math.min(65535, Math.round(v))));
}

const codeSequence = (code: CodeTuple) => ({
  CodeValue: code.value,
  CodingSchemeDesignator: code.scheme,
  CodeMeaning: code.meaning,
});

/**
 * Write a DICOM SEG.
 *
 * @param options see WriteSegOptions
 * @returns the Part 10 bytes and what went into them
 */
export async function writeDicomSeg(options: WriteSegOptions): Promise<WrittenSeg> {
  const dcmjs = options.dcmjs ?? await getDcmjs();
  const d = dcmjs.data as Any;
  const notes: string[] = [];
  const [nx, ny, nz] = options.dims;

  if (!options.sourceInstances.length) {
    throw new Error(
      "writeDicomSeg needs the source instances themselves, not only their UIDs: a SEG's " +
        "per-frame groups carry each frame's position and the instance it derives from",
    );
  }
  if (options.labelmap.length !== nx * ny * nz) {
    throw new Error(
      `labelmap is ${options.labelmap.length} voxels but dims ${options.dims.join("x")} needs ` +
        `${nx * ny * nz}`,
    );
  }
  if (!options.segments.length) throw new Error("writeDicomSeg: no segments");

  // --- the source series, as dcmjs sees it ---------------------------------------------------
  const datasets: Any[] = options.sourceInstances.map((buffer) => {
    const dict = d.DicomMessage.readFile(buffer);
    const dataset = d.DicomMetaDictionary.naturalizeDataset(dict.dict);
    dataset._meta = dict.meta;
    return dataset;
  });

  // A SEG's FrameOfReferenceUID is Type 1. A series without one cannot be referenced spatially, so
  // mint one and SAY SO - silently inventing a frame of reference would assert a registration that
  // was never recorded. (docs/MRCOM-PLAN.md section 9.2 leaves the policy open; this is the honest
  // default: mint, record, and never overwrite an existing one.)
  let frameOfReferenceUID = String(datasets[0].FrameOfReferenceUID ?? "");
  if (!frameOfReferenceUID) {
    frameOfReferenceUID = d.DicomMetaDictionary.uid();
    notes.push(
      `the source series carries no FrameOfReferenceUID; minted ${frameOfReferenceUID} for the ` +
        `SEG, which asserts only that these frames share the series' own geometry`,
    );
    for (const dataset of datasets) dataset.FrameOfReferenceUID = frameOfReferenceUID;
  }

  const normalizers = (dcmjs as unknown as Any).normalizers;
  const multiframe = normalizers?.Normalizer?.normalizeToDataset?.(datasets);
  if (!multiframe) throw new Error("dcmjs could not normalize the source series to a multiframe");
  const rows = Number(multiframe.Rows), columns = Number(multiframe.Columns);
  if (rows !== ny || columns !== nx) {
    throw new Error(
      `the source series is ${columns}x${rows} but the labelmap is ${nx}x${ny}: the segmentation ` +
        `was not made on this series`,
    );
  }
  const perFrame: Any[] = multiframe.PerFrameFunctionalGroupsSequence ?? [];
  if (perFrame.length === 0) throw new Error("the normalized series has no per-frame groups");

  // --- frame <-> slice, geometrically -------------------------------------------------------
  /** Frame number (1-based, as DICOM counts) -> labelmap k. */
  const sliceOfFrame = new Map<number, number>();
  const unmatched: string[] = [];
  for (let f = 0; f < perFrame.length; f++) {
    const ipp = asNumbers(perFrame[f]?.PlanePositionSequence?.ImagePositionPatient);
    const hit = ipp.length >= 3 ? frameSliceIndex(ipp, options.ijkToRAS, nz) : null;
    if (!hit) {
      unmatched.push(`frame ${f + 1} at [${ipp.join(", ")}]`);
      continue;
    }
    sliceOfFrame.set(f + 1, hit.k);
  }
  if (unmatched.length) {
    throw new Error(
      `${unmatched.length} of ${perFrame.length} frames do not land on a labelmap slice, so the ` +
        `segmentation and the series do not describe the same volume: ${
          unmatched.slice(0, 3).join("; ")
        }${unmatched.length > 3 ? ", …" : ""}`,
    );
  }
  if (sliceOfFrame.size !== nz) {
    notes.push(
      `the series has ${sliceOfFrame.size} frames for ${nz} labelmap slices; frames with no slice ` +
        `were skipped`,
    );
  }

  // --- which frames each segment occupies ---------------------------------------------------
  const sliceVoxels = nx * ny;
  interface Planned {
    spec: SegmentSpec;
    frames: number[];
    bitmaps: Uint8Array[];
    voxels: number;
  }
  const planned: Planned[] = [];
  const empty: { labelValue: number; name: string }[] = [];
  for (const spec of options.segments) {
    const frames: number[] = [];
    const bitmaps: Uint8Array[] = [];
    let voxels = 0;
    // Ascending frame number keeps DimensionIndexValues monotonic within a segment, which is what a
    // reader sorting on them expects.
    for (const frame of [...sliceOfFrame.keys()].sort((a, b) => a - b)) {
      const k = sliceOfFrame.get(frame)!;
      const source = options.labelmap.subarray(k * sliceVoxels, (k + 1) * sliceVoxels);
      let on = 0;
      const bitmap = new Uint8Array(sliceVoxels);
      for (let p = 0; p < sliceVoxels; p++) {
        if (source[p] === spec.labelValue) {
          bitmap[p] = 1;
          on++;
        }
      }
      if (on === 0) continue;
      frames.push(frame);
      bitmaps.push(bitmap);
      voxels += on;
    }
    if (!frames.length) {
      empty.push({ labelValue: spec.labelValue, name: spec.name });
      continue;
    }
    planned.push({ spec, frames, bitmaps, voxels });
  }
  if (!planned.length) {
    throw new Error(
      `every segment is empty (${
        options.segments.map((s) => s.name).join(", ")
      }): there is nothing to write`,
    );
  }
  if (empty.length) {
    notes.push(`skipped ${empty.length} empty segment(s): ${empty.map((s) => s.name).join(", ")}`);
  }

  // --- build it ------------------------------------------------------------------------------
  const seg = new (dcmjs.derivations as Any).Segmentation([multiframe], {
    SeriesDescription: options.seriesDescription ?? "Segmentation",
    SeriesNumber: options.seriesNumber ?? 42,
    ContentLabel: options.contentLabel ?? "SEGMENTATION",
    ContentDescription: options.contentDescription ?? "",
    ContentCreatorName: options.contentCreatorName ?? "",
    Manufacturer: options.manufacturer ?? "SlicerLive",
    ManufacturerModelName: options.manufacturerModelName ?? "SlicerLive MRCOM",
    SoftwareVersions: options.softwareVersions ?? "1",
    InstanceNumber: String(options.instanceNumber ?? 1),
  });
  const dataset = seg.dataset as Any;
  if (options.seriesInstanceUID) dataset.SeriesInstanceUID = options.seriesInstanceUID;
  if (options.sopInstanceUID) dataset.SOPInstanceUID = options.sopInstanceUID;
  // DerivedDataset copies the reference's _meta, so an implicit-VR source would otherwise make our
  // output implicit VR too (docs/MRCOM-PLAN.md section 4, finding 5).
  dataset._meta = dataset._meta ?? {};
  dataset._meta.TransferSyntaxUID = { vr: "UI", Value: ["1.2.840.10008.1.2.1"] };
  dataset._meta.MediaStorageSOPClassUID = { vr: "UI", Value: [SEG_SOP_CLASS] };
  dataset._meta.MediaStorageSOPInstanceUID = { vr: "UI", Value: [String(dataset.SOPInstanceUID)] };
  if (!dataset.FrameOfReferenceUID) dataset.FrameOfReferenceUID = frameOfReferenceUID;

  seg.setNumberOfFrames(planned.reduce((n, p) => n + p.frames.length, 0));

  const written: WrittenSegSegment[] = [];
  for (const item of planned) {
    const algorithmType = item.spec.algorithmType ?? "MANUAL";
    if (algorithmType !== "MANUAL" && !item.spec.algorithmName) {
      throw new Error(
        `segment "${item.spec.name}" is ${algorithmType}, which DICOM requires a ` +
          `SegmentAlgorithmName for`,
      );
    }
    // One flat buffer in the same order as `frames`, which is what addSegment appends.
    const pixels = new Uint8Array(item.frames.length * sliceVoxels);
    for (let i = 0; i < item.bitmaps.length; i++) pixels.set(item.bitmaps[i], i * sliceVoxels);
    seg.addSegment({
      SegmentLabel: item.spec.name,
      SegmentAlgorithmType: algorithmType,
      ...(item.spec.algorithmName ? { SegmentAlgorithmName: item.spec.algorithmName } : {}),
      SegmentedPropertyCategoryCodeSequence: codeSequence(item.spec.category ?? DEFAULT_CATEGORY),
      SegmentedPropertyTypeCodeSequence: codeSequence(item.spec.type ?? DEFAULT_TYPE),
      RecommendedDisplayCIELabValue: cielab(dcmjs, item.spec.color),
    }, pixels, item.frames);
    written.push({
      segmentNumber: written.length + 1,
      labelValue: item.spec.labelValue,
      name: item.spec.name,
      frames: item.frames.length,
      voxels: item.voxels,
    });
  }
  seg.bitPackPixelData();

  // After the segments, so an explicit contentCreatorName option still wins, and before the write.
  for (const [tag, value] of Object.entries(provenanceAttributes(options.provenance ?? {}))) {
    if (tag === "ContentCreatorName" && options.contentCreatorName) continue;
    dataset[tag] = value;
  }

  // BitsAllocated is 1, so PixelData is OB - dcmjs guesses from the dictionary's "ox" otherwise.
  dataset._vrMap = { ...(dataset._vrMap ?? {}), PixelData: "OB" };

  // datasetToDict().write(), NOT datasetToBuffer(): the latter wraps the result in Node's Buffer,
  // which does not exist in a browser - and this module has to run in both (it is the same code
  // path the page and SlicerAlbula's Deno server use). logic/mrcom/write.ts does the same.
  const bytes = new Uint8Array(d.datasetToDict(dataset).write() as ArrayBuffer);
  const referencedInstances = ((): string[] => {
    const series = dataset.ReferencedSeriesSequence;
    const first = Array.isArray(series) ? series[0] : series;
    const list = first?.ReferencedInstanceSequence;
    const items = Array.isArray(list) ? list : list ? [list] : [];
    return items.map((i: Any) => String(i.ReferencedSOPInstanceUID));
  })();

  return {
    bytes,
    sopClassUID: SEG_SOP_CLASS,
    sopInstanceUID: String(dataset.SOPInstanceUID),
    seriesInstanceUID: String(dataset.SeriesInstanceUID),
    studyInstanceUID: String(dataset.StudyInstanceUID),
    frameOfReferenceUID: String(dataset.FrameOfReferenceUID ?? frameOfReferenceUID),
    numberOfFrames: Number(dataset.NumberOfFrames),
    segments: written,
    referencedInstances,
    empty,
    notes,
  };
}
