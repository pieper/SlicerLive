// Read a DICOM Segmentation back into a labelmap on ITS OWN grid, and a Spatial Registration back
// into a transform.
//
// The counterpart to segmentation-grid.ts and registration.ts, and written to the same standard
// rather than to what those two happen to emit: frames are placed by their own
// PlanePositionSequence projected on the plane normal, not by their order in the file, because
// nothing requires a conformant SEG to store them in slice order and several do not.

import { type Dcmjs, getDcmjs } from "../mrcom/dcmjs.ts";
import { SEG_SOP_CLASS } from "./segmentation.ts";
import { SPATIAL_REGISTRATION_SOP_CLASS } from "./registration.ts";

export interface ReadSegment {
  segmentNumber: number;
  name: string;
  /** RGB 0..1, from RecommendedDisplayCIELabValue when present. */
  color?: [number, number, number];
  voxels: number;
}

export interface ReadSeg {
  /** Label values are SegmentNumber, so they match `segments`. C order (k, j, i).
   *
   *  The grid is the OCCUPIED extent, not whatever grid the segmentation was cut from: a SEG
   *  stores frames only where a segment exists, so there is nothing in the object that says how
   *  much empty space surrounded it. `ijkToRAS` places this extent correctly, which is what
   *  matters. */
  labels: Uint8Array;
  dims: [number, number, number];
  /** LPS of voxel (0,0,0). */
  originLPS: [number, number, number];
  /** mm along i, j, k. */
  spacing: [number, number, number];
  /** ImageOrientationPatient: increasing column, then increasing row. */
  orientationLPS: number[];
  /** Row-major ijk -> RAS, ready for patientToTextureFromIjkToRAS. */
  ijkToRAS: number[];
  frameOfReferenceUID: string;
  studyInstanceUID: string;
  seriesInstanceUID: string;
  segments: ReadSegment[];
  /** Frames whose position did not land on the reconstructed grid. Non-zero means the object is
   *  not a regular volume and the caller should not trust the labelmap. */
  droppedFrames: number;
}

const num = (v: unknown): number => (typeof v === "number" ? v : parseFloat(String(v)));

/** RGB 0..1 from a DICOM CIELab triple, or undefined. */
function labToRgb(dcmjs: Dcmjs, lab: unknown): [number, number, number] | undefined {
  if (!Array.isArray(lab) || lab.length < 3) return undefined;
  const f = (dcmjs.data as unknown as { Colors?: { dicomlab2RGB?(v: number[]): number[] } })
    .Colors?.dicomlab2RGB?.(lab.map(num));
  if (!f || f.length < 3 || f.some((v) => !Number.isFinite(v))) return undefined;
  return [f[0], f[1], f[2]];
}

/** Decode a Segmentation into a labelmap on the grid the object itself declares. */
export async function readDicomSeg(bytes: ArrayBuffer, dcmjsIn?: Dcmjs): Promise<ReadSeg> {
  const dcmjs = dcmjsIn ?? await getDcmjs();
  // A naturalized dataset is a bag of DICOM attributes; typing it loosely at this one boundary is
  // honest, and every field is validated below rather than trusted.
  // deno-lint-ignore no-explicit-any
  const ds = dcmjs.data.DicomMetaDictionary.naturalizeDataset(dcmjs.data.DicomMessage.readFile(bytes).dict) as Record<string, any>;
  if (ds.SOPClassUID !== SEG_SOP_CLASS) throw new Error(`not a Segmentation: ${ds.SOPClassUID}`);
  if (String(ds.SegmentationType).toUpperCase() !== "BINARY") {
    throw new Error(`only BINARY segmentations are read, not ${ds.SegmentationType}`);
  }

  const rows = num(ds.Rows), cols = num(ds.Columns), nf = num(ds.NumberOfFrames);
  const shared = (Array.isArray(ds.SharedFunctionalGroupsSequence) ? ds.SharedFunctionalGroupsSequence[0] : ds.SharedFunctionalGroupsSequence) ?? {};
  const pm = shared.PixelMeasuresSequence?.[0] ?? shared.PixelMeasuresSequence;
  const po = shared.PlaneOrientationSequence?.[0] ?? shared.PlaneOrientationSequence;
  const iop = (po?.ImageOrientationPatient ?? []).map(num);
  if (iop.length !== 6) throw new Error("no ImageOrientationPatient in the shared functional groups");
  // PixelSpacing is (between rows, between columns) = (j, i).
  const ps = (pm?.PixelSpacing ?? []).map(num);
  const dz = num(pm?.SpacingBetweenSlices ?? pm?.SliceThickness ?? 1);
  if (ps.length !== 2 || !(dz > 0)) throw new Error("no usable PixelMeasures in the shared functional groups");

  const colDir = iop.slice(0, 3), rowDir = iop.slice(3, 6);
  const nrm = [
    colDir[1] * rowDir[2] - colDir[2] * rowDir[1],
    colDir[2] * rowDir[0] - colDir[0] * rowDir[2],
    colDir[0] * rowDir[1] - colDir[1] * rowDir[0],
  ];

  const perFrame = ds.PerFrameFunctionalGroupsSequence ?? [];
  if (perFrame.length !== nf) throw new Error(`NumberOfFrames is ${nf} but there are ${perFrame.length} per-frame groups`);

  // Where each frame sits along the normal. Frames are NOT assumed to be in order.
  // deno-lint-ignore no-explicit-any
  const pos = perFrame.map((f: any) => {
    const p = (f.PlanePositionSequence?.[0]?.ImagePositionPatient ?? []).map(num);
    if (p.length !== 3) throw new Error("a frame has no ImagePositionPatient");
    return p;
  });
  const proj = pos.map((p: number[]) => p[0] * nrm[0] + p[1] * nrm[1] + p[2] * nrm[2]);
  const minProj = Math.min(...proj);
  const kOf = proj.map((v: number) => Math.round((v - minProj) / dz));
  const nz = Math.max(...kOf) + 1;

  // The origin is the frame lowest along the normal.
  const originLPS = pos[proj.indexOf(minProj)] as [number, number, number];

  const raw = ds.PixelData;
  const buf = ArrayBuffer.isView(raw)
    ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    : new Uint8Array(Array.isArray(raw) ? raw[0] : raw);
  const area = rows * cols;
  if (buf.length * 8 < nf * area) throw new Error("PixelData is shorter than the declared frames");

  const labels = new Uint8Array(cols * rows * nz);
  const voxels = new Map<number, number>();
  let droppedFrames = 0;
  for (let f = 0; f < nf; f++) {
    const seg = num(perFrame[f].SegmentIdentificationSequence?.[0]?.ReferencedSegmentNumber ?? 0);
    const k = kOf[f];
    if (!seg || k < 0 || k >= nz) { droppedFrames++; continue; }
    // One contiguous bit stream across all frames, least significant bit first (PS3.5 8.1.1).
    const base = f * area;
    const out = k * area;
    let n = 0;
    for (let i = 0; i < area; i++) {
      const b = base + i;
      if ((buf[b >> 3] >> (b & 7)) & 1) { labels[out + i] = seg; n++; }
    }
    voxels.set(seg, (voxels.get(seg) ?? 0) + n);
  }

  // deno-lint-ignore no-explicit-any
  const segments: ReadSegment[] = (ds.SegmentSequence ?? []).map((s: any) => {
    const n = num(s.SegmentNumber);
    return {
      segmentNumber: n,
      name: String(s.SegmentLabel ?? `segment ${n}`),
      color: labToRgb(dcmjs, s.RecommendedDisplayCIELabValue),
      voxels: voxels.get(n) ?? 0,
    };
  });

  // Row-major ijk -> RAS. DICOM is LPS; RAS negates x and y.
  const f = (v: number[], s: number) => [-v[0] * s, -v[1] * s, v[2] * s];
  const C = f(colDir, ps[1]), R = f(rowDir, ps[0]), N = f(nrm, dz);
  const ijkToRAS = [
    C[0], R[0], N[0], -originLPS[0],
    C[1], R[1], N[1], -originLPS[1],
    C[2], R[2], N[2], originLPS[2],
    0, 0, 0, 1,
  ];

  return {
    labels,
    dims: [cols, rows, nz],
    originLPS,
    spacing: [ps[1], ps[0], dz],
    orientationLPS: iop,
    ijkToRAS,
    frameOfReferenceUID: String(ds.FrameOfReferenceUID ?? ""),
    studyInstanceUID: String(ds.StudyInstanceUID ?? ""),
    seriesInstanceUID: String(ds.SeriesInstanceUID ?? ""),
    segments,
    droppedFrames,
  };
}

export interface ReadRegItem {
  frameOfReferenceUID: string;
  transformationType: string;
  /** Row-major 4x4 in LPS, as stored. */
  matrixLPS: number[];
  /** The same transform expressed in RAS, which is what the renderer works in. */
  matrixRAS: number[];
}

export interface ReadReg {
  /** The frame everything is registered INTO. */
  frameOfReferenceUID: string;
  studyInstanceUID: string;
  items: ReadRegItem[];
}

const FLIP = [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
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

/** Decode a Spatial Registration. The flip back to RAS is the same conjugation as on the way out. */
export async function readDicomReg(bytes: ArrayBuffer, dcmjsIn?: Dcmjs): Promise<ReadReg> {
  const dcmjs = dcmjsIn ?? await getDcmjs();
  // deno-lint-ignore no-explicit-any
  const ds = dcmjs.data.DicomMetaDictionary.naturalizeDataset(dcmjs.data.DicomMessage.readFile(bytes).dict) as Record<string, any>;
  if (ds.SOPClassUID !== SPATIAL_REGISTRATION_SOP_CLASS) {
    throw new Error(`not a Spatial Registration: ${ds.SOPClassUID}`);
  }
  const seq = ds.RegistrationSequence ?? [];
  if (!seq.length) throw new Error("a registration with no RegistrationSequence");
  return {
    frameOfReferenceUID: String(ds.FrameOfReferenceUID ?? ""),
    studyInstanceUID: String(ds.StudyInstanceUID ?? ""),
    // deno-lint-ignore no-explicit-any
    items: seq.map((it: any) => {
      const m = it.MatrixRegistrationSequence?.[0]?.MatrixSequence?.[0] ?? {};
      const lps = (m.FrameOfReferenceTransformationMatrix ?? []).map(num);
      if (lps.length !== 16) throw new Error("a registration item has no 4x4 matrix");
      return {
        frameOfReferenceUID: String(it.FrameOfReferenceUID ?? ""),
        transformationType: String(m.FrameOfReferenceTransformationMatrixType ?? "RIGID"),
        matrixLPS: lps,
        matrixRAS: mul(FLIP, mul(lps, FLIP)),
      };
    }),
  };
}
