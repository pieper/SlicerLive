// Write a DICOM Spatial Registration object (PS3.3 A.39.1), so a rigid alignment computed here can
// be read back by Slicer, OHIF or anything else that speaks DICOM.
//
// A registration is the one derived object whose whole content is a frame-of-reference claim, so
// the UIDs are not bookkeeping -- they ARE the payload:
//
//   * FrameOfReferenceUID on the object is the FIXED study's frame. That is the space everything
//     is being brought into.
//   * Each item of RegistrationSequence names the frame it describes and carries the matrix that
//     maps THAT frame into the object's frame. The fixed study therefore gets an identity item,
//     which is not redundant: a reader has to be told which of the two frames is the target.
//   * ReferencedSeriesSequence inside each item points at the actual series, so a viewer can find
//     the images without guessing.
//
// The matrix is written ROW-MAJOR in 16 values, which is what FrameOfReferenceTransformationMatrix
// is defined as -- and happens to be the convention ijkToRAS already uses here.
//
// COORDINATES. DICOM works in LPS; SlicerLive works in RAS. The two differ by negating x and y,
// so a transform expressed in RAS must be conjugated by that flip on the way out:
// M_lps = F . M_ras . F, where F = diag(-1, -1, 1, 1) and F is its own inverse. Writing a RAS
// matrix into a DICOM object unconverted produces a registration that looks plausible and is
// wrong in a way no validator would catch.
//
// DOM-free: bytes out, dcmjs injected or loaded the same way logic/dicom/segmentation.ts does.

import { type Dcmjs, getDcmjs } from "../mrcom/dcmjs.ts";
import { type Provenance, provenanceAttributes } from "./annotator.ts";

export const SPATIAL_REGISTRATION_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.66.1";

/** RAS -> LPS, and LPS -> RAS: the same matrix, since it is its own inverse. */
const RAS_LPS_FLIP = [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a: readonly number[], b: readonly number[]): number[] {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c];
      o[r * 4 + c] = s;
    }
  }
  return o;
}

/** Express a row-major RAS transform in LPS, which is what DICOM stores. */
export const rasToLpsMatrix = (m: readonly number[]): number[] => mul(RAS_LPS_FLIP, mul(m, RAS_LPS_FLIP));

export const IDENTITY_4X4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export interface RegisteredSeries {
  /** The frame of reference this item describes. */
  frameOfReferenceUID: string;
  /** Series to point at, so a reader can find the images. */
  seriesInstanceUID?: string;
  /** SOP class / instance pairs of the referenced images. Optional but strongly preferred. */
  instances?: { sopClassUID: string; sopInstanceUID: string }[];
  /**
   * Row-major 4x4 taking THIS frame into the fixed frame, in RAS. Omit for the fixed series,
   * which is written as the identity.
   */
  matrixRAS?: readonly number[];
  /** RIGID, RIGID_SCALE or AFFINE. Defaults to RIGID. */
  transformationType?: "RIGID" | "RIGID_SCALE" | "AFFINE";
}

export interface WriteRegOptions {
  /** One Part 10 instance from the FIXED series, to inherit patient and study identity from. */
  referenceInstance: ArrayBuffer;
  /** The frame everything is mapped INTO. */
  fixed: RegisteredSeries;
  /** The frame(s) being mapped. */
  moving: RegisteredSeries[];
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

export interface WrittenReg {
  bytes: Uint8Array;
  sopClassUID: string;
  sopInstanceUID: string;
  seriesInstanceUID: string;
  studyInstanceUID: string;
  /** The FIXED frame: the space this object registers everything into. */
  frameOfReferenceUID: string;
  /** One per RegistrationSequence item, in written order, with the LPS matrix as stored. */
  items: { frameOfReferenceUID: string; transformationType: string; matrixLPS: number[] }[];
}

/** Digits and dots, no component with a leading zero unless it IS zero, at most 64 characters. */
const UID_RE = /^(?!.{65})\d+(\.\d+)*$/;

function requireUid(value: unknown, what: string): string {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw new Error(`cannot write a registration without ${what}`);
  // A UID with anything but digits and dots is silently stripped on write -- "1.2.3.FOR.A" comes
  // back as "1.2.3.." -- and the object then points at a frame of reference that does not exist.
  // Nothing downstream would report that, so it is refused here.
  if (!UID_RE.test(s)) {
    throw new Error(`${what} is not a valid DICOM UID (digits and dots, <=64 chars): ${JSON.stringify(s)}`);
  }
  return s;
}

/**
 * Build a Spatial Registration object.
 *
 * The fixed series is written first, as the identity, and every moving series after it. Refusing
 * to write when a frame of reference is missing is deliberate: a registration whose frames cannot
 * be identified is not a weaker registration, it is a meaningless one.
 */
export async function writeDicomReg(options: WriteRegOptions): Promise<WrittenReg> {
  const dcmjs = options.dcmjs ?? await getDcmjs();
  const { DicomMessage, DicomMetaDictionary } = dcmjs.data;

  const refDict = DicomMessage.readFile(options.referenceInstance);
  const ref = DicomMetaDictionary.naturalizeDataset(refDict.dict);

  const studyInstanceUID = requireUid(ref.StudyInstanceUID, "a StudyInstanceUID on the reference instance");
  const fixedFor = requireUid(options.fixed.frameOfReferenceUID, "the fixed FrameOfReferenceUID");
  if (options.moving.length === 0) throw new Error("a registration needs at least one moving frame");

  const item = (s: RegisteredSeries, isFixed: boolean) => {
    const forUid = requireUid(s.frameOfReferenceUID, "a FrameOfReferenceUID for every registered series");
    const ras = isFixed ? IDENTITY_4X4 : (s.matrixRAS ?? IDENTITY_4X4);
    if (ras.length !== 16) throw new Error("a transformation matrix must have 16 values");
    const lps = isFixed ? IDENTITY_4X4.slice() : rasToLpsMatrix(ras);
    const type = isFixed ? "RIGID" : (s.transformationType ?? "RIGID");
    const out: Record<string, unknown> = {
      FrameOfReferenceUID: forUid,
      MatrixRegistrationSequence: [{
        MatrixSequence: [{
          FrameOfReferenceTransformationMatrixType: type,
          // DICOM stores this as 16 DS values, row-major.
          FrameOfReferenceTransformationMatrix: lps.map((v) => Number(v.toFixed(9))),
        }],
      }],
    };
    if (s.seriesInstanceUID || s.instances?.length) {
      out.ReferencedSeriesSequence = [{
        SeriesInstanceUID: s.seriesInstanceUID,
        ReferencedInstanceSequence: (s.instances ?? []).map((i) => ({
          ReferencedSOPClassUID: i.sopClassUID,
          ReferencedSOPInstanceUID: i.sopInstanceUID,
        })),
      }];
    }
    return { out, forUid, type, lps };
  };

  const fixedItem = item(options.fixed, true);
  const movingItems = options.moving.map((m) => item(m, false));
  const all = [fixedItem, ...movingItems];

  const now = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  const ds: Record<string, unknown> = {
    // Patient and study identity are INHERITED, never invented: a derived object that lands in a
    // different study is lost.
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

    Modality: "REG",
    SOPClassUID: SPATIAL_REGISTRATION_SOP_CLASS,
    SOPInstanceUID: options.sopInstanceUID ?? DicomMetaDictionary.uid(),
    SeriesInstanceUID: options.seriesInstanceUID ?? DicomMetaDictionary.uid(),
    SeriesNumber: options.seriesNumber ?? 700,
    InstanceNumber: options.instanceNumber ?? 1,
    SeriesDescription: options.seriesDescription ?? "Spatial registration",
    SeriesDate: date,
    SeriesTime: time,
    ContentDate: date,
    ContentTime: time,
    InstanceCreationDate: date,
    InstanceCreationTime: time,

    // The frame everything is registered INTO.
    FrameOfReferenceUID: fixedFor,
    ContentLabel: (options.contentLabel ?? "REGISTRATION").toUpperCase().slice(0, 16),
    ContentDescription: options.contentDescription ?? "Rigid registration from organ centroids",
    ContentCreatorName: options.contentCreatorName ?? "",
    RegistrationSequence: all.map((i) => i.out),

    Manufacturer: options.manufacturer ?? "SlicerLive",
    ManufacturerModelName: options.manufacturerModelName ?? "SlicerLive registration",
    SoftwareVersions: "SlicerLive",
    DeviceSerialNumber: "0",
    ...(options.provenance ? provenanceAttributes(options.provenance) : {}),
  };

  // The file-meta group has to be stated explicitly. An implicit-VR source would otherwise leave
  // the derived object claiming its parent's transfer syntax, which is the same trap segmentation.ts
  // documents.
  (ds as Record<string, unknown>)._meta = {
    TransferSyntaxUID: { vr: "UI", Value: ["1.2.840.10008.1.2.1"] },
    MediaStorageSOPClassUID: { vr: "UI", Value: [SPATIAL_REGISTRATION_SOP_CLASS] },
    MediaStorageSOPInstanceUID: { vr: "UI", Value: [String(ds.SOPInstanceUID)] },
    ImplementationClassUID: { vr: "UI", Value: [DicomMetaDictionary.uid()] },
    ImplementationVersionName: { vr: "SH", Value: ["SlicerLive"] },
  };

  // datasetToDict().write(), NOT datasetToBuffer(): the latter wraps the result in Node's Buffer,
  // which does not exist in a browser, and this has to run in both.
  const bytes = new Uint8Array(dcmjs.data.datasetToDict(ds).write() as ArrayBuffer);

  return {
    bytes,
    sopClassUID: SPATIAL_REGISTRATION_SOP_CLASS,
    sopInstanceUID: ds.SOPInstanceUID as string,
    seriesInstanceUID: ds.SeriesInstanceUID as string,
    studyInstanceUID,
    frameOfReferenceUID: fixedFor,
    items: all.map((i) => ({
      frameOfReferenceUID: i.forUid,
      transformationType: i.type,
      matrixLPS: i.lps,
    })),
  };
}
