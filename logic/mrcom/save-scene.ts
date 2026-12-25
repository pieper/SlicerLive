// Saving a SlicerLive scene back where Slicer can read it: a derived SEG series for the
// segmentations, and an MRCOM bundle for the scene itself.
//
// This is the write half of the proof of concept. It is ADDITIVE, and deliberately so: it writes
// NEW DICOM FILES into a folder and never touches ctkDICOM.sql. Writing SQLite b-trees from
// TypeScript to keep the Displayed* columns, the tag cache and ColumnDisplayProperties consistent
// would be a large amount of code whose failure mode is a corrupted database somebody cares about,
// and Slicer's own Import does all of it correctly in two clicks. So the contract is: we produce
// conformant objects, Slicer indexes them. The returned report carries the exact instruction.
//
// Shape of a save (docs/MRCOM-PLAN.md section 3.4 - one derived series per modality per save):
//
//   <folder>/segmentation-N.dcm   one SEG per segmentation node, ALL in one derived SEG series
//   <folder>/scene.dcm            the MRCOM bundle: a Secondary Capture in its own OT series
//   <folder>/README.txt           what to do with them
//
// The bundle's ReferencedSeriesSequence records the source series FIRST (item 0 is normatively the
// primary parent) and then the SEG series we just wrote, so the lineage is legible to a provenance
// indexer from standard attributes alone - no private block needed. The segmentation's voxels are
// still EMBEDDED in the bundle, because the reader side of `dicom-seg` references is M6 (plan
// section 3.8): the SEG is the object Slicer reads, the embedded labelmap is what makes the bundle
// openable on its own, and a binary labelmap deflates to very little.
//
// DOM-free. The caller supplies labelmap bytes, so fetching a zarr (which needs the render layer)
// stays outside logic/.

import type { MrsonNode } from "../../render/mrson.ts";
import { type WritableDirectory } from "../dicomdb/directory.ts";
import type { Provenance } from "../dicom/annotator.ts";
import {
  type CodeTuple,
  type SegmentSpec,
  type WrittenSeg,
  writeDicomSeg,
} from "../dicom/segmentation.ts";
import { getDcmjs } from "../dicom/dcmjs.ts";
import type { MrcomModeRequest } from "./format.ts";
import type { CapturedFrame } from "./sc-pixels.ts";
import { type WriteBundleOpts, type WrittenBundle, writeMrcomBundle } from "./write.ts";

/** One source series, with the bytes a SEG needs to reference it properly. */
export interface SourceSeries {
  seriesInstanceUID: string;
  /** The study it belongs to; lets a bundle declare instances that live in another study. */
  studyInstanceUID?: string;
  sopClassUID?: string;
  /** Part 10 bytes of the series' instances. */
  instances: ArrayBuffer[];
  /** The instance UIDs, in the order the volume was reconstructed from. */
  sopInstanceUIDs?: string[];
}

export interface SaveSceneOptions {
  /** Where to write. Normally the ctkDICOMDatabase directory itself. */
  directory: WritableDirectory;
  /** Subfolder, relative to the directory. Default `MRCOM/<timestamp>`. */
  folder?: string;
  nodes: Record<string, MrsonNode> | Map<string, MrsonNode>;
  /** Blob bytes by hash, for the bundle's embedded bulk. */
  blobs?: (hash: string) => Promise<Uint8Array | null>;
  /** The series the scene was authored over. The first is the primary parent unless named. */
  sourceSeries: SourceSeries[];
  primaryParentSeries?: string;
  /** A segmentation node's labelmap, C order (k, j, i), one byte per voxel. */
  labelmap?: (nodeId: string) => Promise<Uint8Array | null>;
  /** Terminology per segment name, when the UI has it. */
  terminology?: (nodeId: string, labelValue: number) => { category?: CodeTuple; type?: CodeTuple };
  screenshot?: CapturedFrame;
  mode?: MrcomModeRequest;
  seriesDescription?: string;
  /** Who made the annotations and which cohort they belong to; stamped on every object written. */
  provenance?: Provenance;
  /** Passed through to the bundle writer. */
  bundle?: Partial<Pick<WriteBundleOpts, "producer" | "producerVersion" | "maxBytes" | "blobBase">>;
}

export interface SavedFile {
  /** Path relative to the directory. */
  path: string;
  bytes: number;
  kind: "segmentation" | "bundle" | "readme";
  sopInstanceUID?: string;
  seriesInstanceUID?: string;
}

export interface SaveSceneReport {
  /** The folder written, relative to the directory. */
  folder: string;
  /** Something a user can be shown: the directory plus the folder. */
  location: string;
  files: SavedFile[];
  segmentations: WrittenSeg[];
  /** The SEG series every segmentation went into, absent when there were none. */
  segmentationSeriesUID?: string;
  bundle: WrittenBundle;
  /** Everything a reader should know, including anything that could not be written. */
  notes: string[];
  /** The sentence to put in front of the user. */
  importHint: string;
}

const nodeList = (nodes: SaveSceneOptions["nodes"]): MrsonNode[] =>
  nodes instanceof Map ? [...nodes.values()] : Object.values(nodes);

/** A filesystem- and DICOM-safe stamp, and the same one the bundle's manifest records. */
function stamp(): string {
  const iso = new Date().toISOString();
  return iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + "-" + iso.slice(11, 13) +
    iso.slice(14, 16) + iso.slice(17, 19);
}

const segmentsOf = (node: MrsonNode): SegmentSpec[] => {
  const raw = (node as unknown as { segments?: unknown }).segments;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => s as { labelValue?: unknown; name?: unknown; color?: unknown })
    .filter((s) => Number.isFinite(Number(s.labelValue)))
    .map((s, i) => ({
      labelValue: Number(s.labelValue),
      name: String(s.name ?? `Segment_${i + 1}`),
      color: Array.isArray(s.color) ? (s.color as unknown[]).map(Number) : undefined,
    }));
};

const README = (report: {
  folder: string;
  files: SavedFile[];
  segmentations: WrittenSeg[];
  notes: string[];
}): string =>
  [
    "MRCOM scene save",
    "================",
    "",
    "These files were written by SlicerLive. They are ORDINARY DICOM objects and nothing in the",
    "DICOM database beside them was modified - no index, no tag cache, no existing series.",
    "",
    "To see them in 3D Slicer:",
    "",
    "  1. Open the DICOM module.",
    "  2. Press Import, and choose this folder.",
    "  3. Leave \"Copy imported files\" as you prefer; either way the database indexes them.",
    "  4. The new series appear under the same patient and study as the images they were made from.",
    "",
    "What is here:",
    "",
    ...report.files.map((f) =>
      `  ${f.path}  (${f.bytes} bytes, ${f.kind}${f.seriesInstanceUID ? `, series ${f.seriesInstanceUID}` : ""})`
    ),
    "",
    ...(report.segmentations.length
      ? [
        "Segments:",
        "",
        ...report.segmentations.flatMap((seg) =>
          seg.segments.map((s) =>
            `  ${s.name}: ${s.voxels} voxels over ${s.frames} frame(s), segment ${s.segmentNumber}`
          )
        ),
        "",
      ]
      : []),
    "The Secondary Capture (scene.dcm) opens in any viewer as a picture of the scene. Its private",
    "MRCOM block carries the mrson scene itself, which SlicerLive reads back losslessly; a reader",
    "that does not know MRCOM simply shows the picture. Note that a de-identifier removes private",
    "blocks by default (PS3.15 Annex E), which would strip the scene and leave the picture.",
    "",
    ...(report.notes.length ? ["Notes:", "", ...report.notes.map((n) => `  - ${n}`), ""] : []),
  ].join("\n");

/**
 * Write a scene's segmentations and its MRCOM bundle into a folder Slicer can import.
 *
 * @param options see SaveSceneOptions
 * @returns what was written, and what to tell the user
 */
export async function saveSceneToDicom(options: SaveSceneOptions): Promise<SaveSceneReport> {
  const dcmjs = await getDcmjs();
  const notes: string[] = [];
  const folder = (options.folder ?? `MRCOM/${stamp()}`).replace(/^\/+|\/+$/g, "");
  const nodes = nodeList(options.nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));

  if (!options.sourceSeries.length) {
    throw new Error(
      "saveSceneToDicom needs the source series' instances: a SEG references them per frame, and " +
        "the bundle inherits its patient and study from a real instance rather than from index text",
    );
  }
  const primary = options.primaryParentSeries
    ? options.sourceSeries.find((s) => s.seriesInstanceUID === options.primaryParentSeries) ??
      options.sourceSeries[0]
    : options.sourceSeries[0];
  if (options.primaryParentSeries && primary.seriesInstanceUID !== options.primaryParentSeries) {
    notes.push(
      `the series named as primary parent (${options.primaryParentSeries}) was not supplied, so ` +
        `${primary.seriesInstanceUID} is recorded instead`,
    );
  }

  // --- the segmentations, all in ONE derived SEG series ---------------------------------------
  const files: SavedFile[] = [];
  const segmentations: WrittenSeg[] = [];
  const segNodes = nodes.filter((n) => n.type === "segmentation" && segmentsOf(n).length > 0);
  let segSeriesUID: string | undefined;
  if (segNodes.length && !options.labelmap) {
    notes.push(
      `${segNodes.length} segmentation(s) were skipped: no labelmap getter was supplied, so their ` +
        `voxels could not be read`,
    );
  }
  for (const node of segNodes) {
    if (!options.labelmap) break;
    const specs = segmentsOf(node).map((spec) => ({
      ...spec,
      ...(options.terminology?.(node.id, spec.labelValue) ?? {}),
    }));
    const labelmap = await options.labelmap(node.id);
    if (!labelmap) {
      notes.push(`${node.name ?? node.id}: its labelmap could not be read, so no SEG was written`);
      continue;
    }
    // Which series this segmentation was drawn on: its source image's DICOM origin, falling back
    // to the primary parent, which is the single-volume case.
    const sourceId = ((node.refs as Record<string, string[]> | undefined)?.source ?? [])[0];
    const sourceNode = sourceId ? byId.get(sourceId) : undefined;
    const wantUID = sourceNode?.dicom?.seriesInstanceUID;
    const series = (wantUID && options.sourceSeries.find((s) => s.seriesInstanceUID === wantUID)) ||
      primary;
    if (wantUID && series.seriesInstanceUID !== wantUID) {
      notes.push(
        `${node.name ?? node.id} was drawn on series ${wantUID}, which was not supplied; its SEG ` +
          `references ${series.seriesInstanceUID} instead`,
      );
    }
    try {
      const written = await writeDicomSeg({
        dcmjs,
        sourceInstances: series.instances,
        labelmap,
        dims: node.dims as [number, number, number],
        ijkToRAS: node.ijkToRAS as number[],
        segments: specs,
        seriesDescription: options.seriesDescription ?? "SlicerLive Segmentation",
        seriesNumber: 9702,
        seriesInstanceUID: segSeriesUID,
        instanceNumber: segmentations.length + 1,
        ...(options.provenance ? { provenance: options.provenance } : {}),
        ...(options.provenance?.annotator?.name ? {} : { contentCreatorName: "SlicerLive" }),
      });
      segSeriesUID = written.seriesInstanceUID;
      segmentations.push(written);
      notes.push(...written.notes.map((n) => `${node.name ?? node.id}: ${n}`));
      const path = `${folder}/segmentation-${segmentations.length}.dcm`;
      await options.directory.writeFile(path, written.bytes);
      files.push({
        path,
        bytes: written.bytes.byteLength,
        kind: "segmentation",
        sopInstanceUID: written.sopInstanceUID,
        seriesInstanceUID: written.seriesInstanceUID,
      });
    } catch (error) {
      // One unwritable segmentation must not lose the whole save: the scene bundle still carries
      // its voxels, so the user keeps their work either way.
      notes.push(
        `${node.name ?? node.id}: no SEG could be written (${
          (error as Error).message
        }); its voxels are still embedded in the scene bundle`,
      );
    }
  }

  // --- the scene bundle ----------------------------------------------------------------------
  // Item 0 is the primary parent, normatively. The SEG series we just wrote follows, so a reader
  // that only understands standard attributes still sees the whole derived set.
  const seriesReference = (series: SourceSeries) => ({
    seriesInstanceUID: series.seriesInstanceUID,
    ...(series.sopClassUID ? { sopClassUID: series.sopClassUID } : {}),
    ...(series.sopInstanceUIDs ? { instances: series.sopInstanceUIDs } : {}),
    ...(series.studyInstanceUID ? { studyInstanceUID: series.studyInstanceUID } : {}),
  });
  const referencedSeries = [
    seriesReference(primary),
    ...options.sourceSeries
      .filter((s) => s.seriesInstanceUID !== primary.seriesInstanceUID)
      .map(seriesReference),
    ...(segSeriesUID
      ? [{
        seriesInstanceUID: segSeriesUID,
        sopClassUID: "1.2.840.10008.5.1.4.1.1.66.4",
        instances: segmentations.map((s) => s.sopInstanceUID),
      }]
      : []),
  ];

  const bundle = await writeMrcomBundle({
    nodes: options.nodes,
    blobs: options.blobs,
    mode: options.mode ?? "auto",
    screenshot: options.screenshot,
    ...(options.provenance ? { provenance: options.provenance } : {}),
    reference: {
      // Real tags from a real instance: never a Displayed* column from the index, which holds
      // reformatted values that violate VR limits (docs/MRCOM-PLAN.md section 2b).
      bytes: new Uint8Array(primary.instances[0]),
      referencedSeries,
      primaryParentSeries: primary.seriesInstanceUID,
    },
    ...options.bundle,
  });
  const bundlePath = `${folder}/scene.dcm`;
  await options.directory.writeFile(bundlePath, bundle.bytes);
  files.push({
    path: bundlePath,
    bytes: bundle.bytes.byteLength,
    kind: "bundle",
    sopInstanceUID: bundle.sopInstanceUID,
    seriesInstanceUID: bundle.seriesInstanceUID,
  });
  for (const coercion of bundle.coercions) {
    notes.push(`${coercion.tag}: ${coercion.note} ("${coercion.from}" -> "${coercion.to}")`);
  }
  if (bundle.missingBlobs.length) {
    notes.push(
      `${bundle.missingBlobs.length} blob(s) could not be fetched and are NOT in the bundle; it ` +
        `will need them from ${bundle.manifest.scene.blobBase ?? "a blob base"} to open`,
    );
  }

  const readmePath = `${folder}/README.txt`;
  const readme = new TextEncoder().encode(README({ folder, files, segmentations, notes }));
  await options.directory.writeFile(readmePath, readme);
  files.push({ path: readmePath, bytes: readme.byteLength, kind: "readme" });

  // describe() may already end in a slash (an HTTP base does), and "x//y" in a path a user is
  // about to copy is a small thing that looks like a bug.
  const where = `${options.directory.describe().replace(/\/+$/, "")}/${folder}`;
  // A database reached over HTTP is a server in front of a directory, and it is that DIRECTORY
  // Slicer imports - the URL would be useless in the Import dialog.
  const served = /^https?:\/\//.test(options.directory.describe());

  return {
    folder,
    location: where,
    files,
    segmentations,
    segmentationSeriesUID: segSeriesUID,
    bundle,
    notes,
    importHint: served
      ? `Open Slicer's DICOM module, press Import and choose ${folder} inside the directory ` +
        `${options.directory.describe()} serves`
      : `Open Slicer's DICOM module, press Import and choose ${where}`,
  };
}
