// Writing an MRCOM scene bundle: one DICOM Secondary Capture carrying an mrson scene.
//
// Spec: docs/MRCOM-SCENE-BUNDLE.md. Uint8Array in, Uint8Array out, DOM-free, so SlicerAlbula's Deno
// server and a browser page use the same code (docs/MRCOM-PLAN.md section 5).

import type { MrsonNode } from "../../render/mrson.ts";
import { blobRefs, bulkSources } from "../bulk.ts";
import {
  bytesToArrayBuffer,
  deflateBytes,
  sha256Bytes,
  utf8Encode,
} from "../bytes.ts";
import { getDcmjs } from "../dicom/dcmjs.ts";
import {
  MRCOM_BLOB_TAGS,
  MRCOM_CREATOR,
  MRCOM_DIGEST_ALGORITHM,
  MRCOM_FORMAT_VERSION,
  MRCOM_GROUP,
  MRCOM_TAGS,
  type MrcomEncoding,
  type MrcomManifest,
  type MrcomMode,
  type MrcomModeRequest,
  type MrcomSource,
  modeToCS,
  mrcomTimestamp,
  type RequiredBulk,
  SC_TRANSFER_SYNTAX_UID,
} from "./format.ts";
import { type CapturedFrame, framePixels, placeholderPixels, type ScPixels } from "./sc-pixels.ts";
import { type Provenance, provenanceAttributes } from "../dicom/annotator.ts";
import { type Coercion, coerceAll } from "./vr.ts";

/** Composite context and lineage, from the images the scene was authored over. */
export interface ReferenceContext {
  /** A NATURALIZED reference instance. */
  dataset?: Record<string, unknown>;
  /** Or raw Part 10 bytes, which the writer parses. Implicit VR is tolerated. */
  bytes?: Uint8Array;
  /**
   * Series to record in ReferencedSeriesSequence. ITEM 0 IS THE PRIMARY PARENT, normatively - it is
   * what lets a provenance index find a bundle's parent from standard attributes alone.
   */
  referencedSeries?: {
    seriesInstanceUID: string;
    sopClassUID?: string;
    instances?: string[];
    /**
     * The study this series belongs to. A series in a study OTHER than the bundle's own is
     * declared in StudiesContainingOtherReferencedInstancesSequence, which is the only way a
     * reader learns those instances are not where the bundle is. Omitted means "the same study".
     */
    studyInstanceUID?: string;
  }[];
  /** Overrides which series is recorded as the primary parent; defaults to referencedSeries[0]. */
  primaryParentSeries?: string;
}

export interface WriteBundleOpts {
  nodes: Record<string, MrsonNode> | Map<string, MrsonNode>;
  /** Fetch a blob by hash. SessionStore#cachedBlob or LocalBlobStore#get both fit. */
  blobs?: (hash: string) => Promise<Uint8Array | null>;
  /** Default "auto", which resolves to "hybrid". */
  mode?: MrcomModeRequest;
  /** RAW pixels. No canvas, no Blob - see sc-pixels.ts. Omitted means a placeholder. */
  screenshot?: CapturedFrame;
  /** Caps the capture's long edge; see sc-pixels.ts DEFAULT_MAX_EDGE. */
  maxEdge?: number;
  reference?: ReferenceContext;
  seriesDescription?: string;
  seriesNumber?: string | number;
  producer?: string;
  producerVersion?: string;
  /** Default "deflate". */
  sceneEncoding?: MrcomEncoding;
  /** Default 512 MiB. A bundle is built as one buffer, so embed mode of a whole study blows up. */
  maxBytes?: number;
  /** Where a reader can fetch blobs this bundle does not carry. */
  blobBase?: string;
  /** Who made the scene and which cohort it belongs to; written as standard attributes. */
  provenance?: Provenance;
}

export interface WrittenBundle {
  bytes: Uint8Array;
  sopInstanceUID: string;
  seriesInstanceUID: string;
  studyInstanceUID: string;
  manifest: MrcomManifest;
  mode: MrcomMode;
  embeddedBlobs: number;
  /** Hashes a reader will have to fetch or re-derive. */
  referencedHashes: string[];
  /** Hashes that were meant to be embedded but could not be fetched. */
  missingBlobs: string[];
  /** Every inherited value that had to be changed to be VR-legal. */
  coercions: Coercion[];
  pixels: { rows: number; columns: number };
}

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

/** The composite context inherited from a reference instance, with each attribute's VR. */
const INHERITED: Record<string, string> = {
  PatientName: "PN",
  PatientID: "LO",
  PatientBirthDate: "DA",
  PatientSex: "CS",
  PatientAge: "AS",
  // Type 2C on General Series, required when the body part is paired. A capture cannot evaluate
  // that, so it carries the parent's answer when the parent has one and stays absent otherwise.
  Laterality: "CS",
  StudyInstanceUID: "UI",
  StudyID: "SH",
  StudyDate: "DA",
  StudyTime: "TM",
  StudyDescription: "LO",
  AccessionNumber: "SH",
  ReferringPhysicianName: "PN",
};

/** A coded concept, in the (scheme, value, meaning) form DICOM states everywhere. */
interface Code {
  scheme: string;
  value: string;
  meaning: string;
}

/** DCM 113076 "Segmentation" has no analogue for a scene; 99MRCOM is this format's own scheme. */
const DERIVATION_CODE: Code = {
  scheme: "99MRCOM",
  value: "MRCOMBUNDLE",
  meaning: "MRCOM mrson scene bundle",
};
const SOURCE_IMAGE_CODE: Code = {
  scheme: "DCM",
  value: "121322",
  meaning: "Source image for image processing operation",
};

const codeItem = (code: Code) => ({
  CodeValue: code.value,
  CodingSchemeDesignator: code.scheme,
  CodeMeaning: code.meaning,
});

/**
 * DA, TM and the UTC offset for one moment, in LOCAL time.
 *
 * dcmjs derives SeriesDate/SeriesTime/ContentDate/ContentTime from `DicomMetaDictionary.date()`
 * and `.time()`, which are `toISOString()` slices and therefore UTC. DICOM reads a bare DA/TM as
 * local time unless Timezone Offset From UTC (0008,0201) says otherwise, so a bundle written at
 * 07:49 Eastern claimed 11:49. Writing local time AND the offset states the moment unambiguously.
 */
function localStamp(at: Date = new Date()): { date: string; time: string; offset: string } {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  // getTimezoneOffset() is minutes to ADD to local to get UTC, i.e. the opposite sign of DICOM's.
  const minutes = -at.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  return {
    date: `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}`,
    time: `${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`,
    offset: `${sign}${p(Math.floor(Math.abs(minutes) / 60))}${p(Math.abs(minutes) % 60)}`,
  };
}

/**
 * Write an MRCOM scene bundle.
 *
 * @param options see WriteBundleOpts
 * @returns the Part 10 bytes and a report of what went into them
 */
export async function writeMrcomBundle(options: WriteBundleOpts): Promise<WrittenBundle> {
  const dcmjs = await getDcmjs();
  const { DicomMetaDictionary, datasetToDict, DicomMessage } = dcmjs.data;
  const { SecondaryCapture } = dcmjs.derivations;

  const nodes = options.nodes instanceof Map
    ? Object.fromEntries(options.nodes)
    : { ...options.nodes };
  const nodeList = Object.values(nodes);

  // ---- 1. the closure, split into what travels and what is referenced --------------------------
  const mode = resolveMode(options.mode ?? "auto");
  const sources = bulkSources(nodeList);
  const reachable = blobRefs(nodeList);

  // A hash is referenceable only if EVERY node that reaches it declares a DICOM origin: if one
  // node has the bytes from a file and another painted them, they have to travel.
  const referenceable = new Set<string>();
  const notReferenceable = new Set<string>();
  for (const source of sources) {
    (source.dicom ? referenceable : notReferenceable).add(source.hash);
  }
  for (const hash of notReferenceable) referenceable.delete(hash);

  const toEmbed = new Set<string>();
  const toReference = new Set<string>();
  for (const hash of reachable) {
    const byReference = mode === "reference" || (mode === "hybrid" && referenceable.has(hash));
    (byReference ? toReference : toEmbed).add(hash);
  }

  // ---- 2. the scene document -------------------------------------------------------------------
  const sceneJson = JSON.stringify({
    mrson: 0,
    blobBase: options.blobBase ?? "blobs/",
    nodes,
  });
  const sceneBytes = utf8Encode(sceneJson);
  const sceneDigest = await sha256Bytes(sceneBytes);
  const sceneEncoding: MrcomEncoding = options.sceneEncoding ?? "deflate";
  const sceneEncoded = sceneEncoding === "deflate" ? await deflateBytes(sceneBytes) : sceneBytes;

  // ---- 3. the blobs that travel ----------------------------------------------------------------
  const fetchBlob = options.blobs ?? (() => Promise.resolve(null));
  const embedded: { hash: string; bytes: Uint8Array }[] = [];
  const missingBlobs: string[] = [];
  let embeddedBytes = 0;
  for (const hash of toEmbed) {
    const bytes = await fetchBlob(hash);
    if (!bytes) {
      missingBlobs.push(hash);
      continue;
    }
    embedded.push({ hash, bytes });
    embeddedBytes += bytes.byteLength;
  }

  // ---- 4. the reference instance, and its composite context ------------------------------------
  const referenceDataset = options.reference?.dataset ??
    (options.reference?.bytes
      // Implicit VR is tolerated on READ; what matters is that the output is not implicit, which
      // the SecondaryCapture derivation pins. docs/MRCOM-SCENE-BUNDLE.md section 1.2.
      ? DicomMetaDictionary.naturalizeDataset(
        DicomMessage.readFile(bytesToArrayBuffer(options.reference.bytes)).dict,
      ) as Record<string, unknown>
      : undefined);

  // Coerce BEFORE the derivation inherits, so it never sees an illegal value. Every change is
  // reported - this is the SlicerAlbula trap (vr.ts header).
  const toCoerce: Record<string, [string, unknown]> = {};
  for (const [tag, vr] of Object.entries(INHERITED)) {
    if (referenceDataset && referenceDataset[tag] !== undefined) {
      toCoerce[tag] = [vr, referenceDataset[tag]];
    }
  }
  const { values: context, coercions } = coerceAll(toCoerce);

  const derivationReference: Record<string, unknown> = {
    ...(referenceDataset ?? {}),
    ...context,
    // The derivation reads _meta for the transfer syntax; it pins Explicit VR LE itself, but an
    // absent _meta would make it fall back to the reference's. Give it an explicit one.
    _meta: { TransferSyntaxUID: { vr: "UI", Value: [SC_TRANSFER_SYNTAX_UID] } },
  };

  // ---- 5. the carrier --------------------------------------------------------------------------
  const pixels: ScPixels = options.screenshot
    ? framePixels(options.screenshot, { maxEdge: options.maxEdge })
    : placeholderPixels();

  const primaryParentSeries = options.reference?.primaryParentSeries ??
    options.reference?.referencedSeries?.[0]?.seriesInstanceUID;

  const referencedSeries = (options.reference?.referencedSeries ?? []).map((series) => ({
    SeriesInstanceUID: series.seriesInstanceUID,
    instances: (series.instances ?? []).map((instance) => ({
      SOPClassUID: series.sopClassUID,
      SOPInstanceUID: instance,
    })),
  }));

  const stamp = localStamp();
  const capture = new SecondaryCapture([derivationReference], {
    SeriesDate: stamp.date,
    SeriesTime: stamp.time,
    ContentDate: stamp.date,
    ContentTime: stamp.time,
    SeriesDescription: options.seriesDescription ?? "MRCOM Scene Bundle",
    SeriesNumber: String(options.seriesNumber ?? 9701),
    Manufacturer: options.producer ?? "SlicerLive",
    ManufacturerModelName: "MRCOM",
    SoftwareVersions: options.producerVersion ?? "0",
    ...(referencedSeries.length ? { referencedSeries } : {}),
  });
  capture.setPixels({
    rows: pixels.rows,
    columns: pixels.columns,
    pixelData: pixels.pixelData,
    samplesPerPixel: pixels.samplesPerPixel,
    bitsAllocated: pixels.bitsAllocated,
    photometricInterpretation: pixels.photometricInterpretation,
  });

  const dataset = capture.dataset as Record<string, unknown>;

  // Re-assert the coerced context on the dataset. DerivedDataset#derive() inherits a FIXED list
  // that does not include StudyDescription, so relying on it would silently drop attributes the
  // caller supplied. Assigning what we coerced makes the bundle's context independent of that
  // list - and these values are already VR-legal, which is the whole point of coercing first.
  for (const [tag, value] of Object.entries(context)) {
    if (value !== "") dataset[tag] = value;
  }

  // PixelData's dictionary VR is "ox" - OB or OW, depending on BitsAllocated - so dcmjs has to be
  // told which. A capture is 8 bits per sample, which makes it a byte stream: OB. Without this,
  // every write logged "No value representation given for PixelData" and dcmjs guessed OW.
  const vrMap = (dataset._vrMap ?? {}) as Record<string, string>;
  dataset._vrMap = { ...vrMap, PixelData: "OB" };

  const sopInstanceUID = String(dataset.SOPInstanceUID ?? "");
  const seriesInstanceUID = String(dataset.SeriesInstanceUID ?? "");
  const studyInstanceUID = String(dataset.StudyInstanceUID ?? "");
  dataset.DerivationDescription = derivationDescription(
    mode,
    nodeList.length,
    referencedSeries.length,
  );
  dataset.DerivationCodeSequence = [codeItem(DERIVATION_CODE)];
  // Standard attributes, never the private block: a de-identifier strips private blocks by
  // default, and provenance that disappears when a dataset is shared is provenance for nobody.
  for (const [tag, value] of Object.entries(provenanceAttributes(options.provenance ?? {}))) {
    dataset[tag] = value;
  }
  dataset.TimezoneOffsetFromUTC = stamp.offset;

  // Type 2C on General Image: required when the image has no Frame of Reference, which an MRCOM
  // bundle deliberately does not (section 3.5 - a capture is not spatially registered).
  dataset.PatientOrientation = "";

  // The Common Instance Reference module says WHERE referenced instances live; the reference
  // itself has to come from the Image IE, or the module describes nothing. Without this,
  // dciodvfy reports "ReferencedSeriesSequence present but Instance does not reference Instances".
  const parent = options.reference?.referencedSeries?.find((series) =>
    series.seriesInstanceUID === primaryParentSeries
  ) ?? options.reference?.referencedSeries?.[0];
  const sourceImages = (parent?.instances ?? []).map((instance) => ({
    ReferencedSOPClassUID: parent?.sopClassUID,
    ReferencedSOPInstanceUID: instance,
    PurposeOfReferenceCodeSequence: [codeItem(SOURCE_IMAGE_CODE)],
  }));
  if (sourceImages.length) dataset.SourceImageSequence = sourceImages;

  // Instances in another study are invisible to a reader that only has ReferencedSeriesSequence,
  // which carries no study of its own.
  const elsewhere = (options.reference?.referencedSeries ?? []).filter((series) =>
    series.studyInstanceUID && series.studyInstanceUID !== studyInstanceUID
  );
  if (elsewhere.length) {
    const byStudy = new Map<string, typeof elsewhere>();
    for (const series of elsewhere) {
      const study = series.studyInstanceUID!;
      byStudy.set(study, [...(byStudy.get(study) ?? []), series]);
    }
    dataset.StudiesContainingOtherReferencedInstancesSequence = [...byStudy].map((
      [study, list],
    ) => ({
      StudyInstanceUID: study,
      ReferencedSeriesSequence: list.map((series) => ({
        SeriesInstanceUID: series.seriesInstanceUID,
        ReferencedInstanceSequence: (series.instances ?? []).map((instance) => ({
          ReferencedSOPClassUID: series.sopClassUID,
          ReferencedSOPInstanceUID: instance,
        })),
      })),
    }));
  }

  // ---- 6. the manifest -------------------------------------------------------------------------
  const required: RequiredBulk[] = [...toReference].map((hash) => {
    const owners = sources.filter((s) => s.hash === hash);
    const entry: RequiredBulk = { hash };
    if (owners.length) {
      entry.nodes = [...new Set(owners.map((o) => o.nodeId))];
      if (owners[0].grid) entry.grid = owners[0].grid;
    }
    return entry;
  });

  const manifestSources: MrcomSource[] = [];
  const seenNodes = new Set<string>();
  for (const source of sources) {
    if (!source.dicom || seenNodes.has(source.nodeId)) continue;
    seenNodes.add(source.nodeId);
    manifestSources.push({ ...source.dicom, nodeId: source.nodeId });
  }
  if (options.blobBase && /^https?:/i.test(options.blobBase)) {
    manifestSources.push({ kind: "blob-base", url: options.blobBase });
  }

  const manifest: MrcomManifest = {
    mrcom: 1,
    mode,
    bundleUID: DicomMetaDictionary.uid(),
    created: mrcomTimestamp(),
    producer: {
      name: options.producer ?? "SlicerLive",
      ...(options.producerVersion ? { version: options.producerVersion } : {}),
      mrson: 0,
    },
    scene: {
      length: sceneEncoded.byteLength,
      encoding: sceneEncoding,
      digest: sceneDigest,
      nodes: nodeList.length,
      blobBase: options.blobBase ?? "blobs/",
    },
    ...(studyInstanceUID || primaryParentSeries || context.PatientID
      ? {
        context: {
          ...(studyInstanceUID ? { studyInstanceUID } : {}),
          ...(context.PatientID ? { patientID: context.PatientID } : {}),
          ...(primaryParentSeries ? { primaryParentSeries } : {}),
        },
      }
      : {}),
    bulk: {
      embedded: { count: embedded.length, bytes: embeddedBytes },
      ...(required.length ? { required } : {}),
      ...(manifestSources.length ? { sources: manifestSources } : {}),
    },
    screenshot: { rows: pixels.rows, columns: pixels.columns },
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestDigest = await sha256Bytes(utf8Encode(manifestJson));

  // ---- 7. the private block --------------------------------------------------------------------
  const dicomDict = datasetToDict(dataset);
  const block = dicomDict.privateBlock(MRCOM_GROUP, MRCOM_CREATOR);
  if (!block) throw new Error("could not reserve the MRCOM private block");

  const set = (name: string, values: unknown) => {
    const element = MRCOM_TAGS[name];
    if (!element) throw new Error(`no such MRCOM element: ${name}`);
    block.set(element.offset, element.vr, values);
  };

  set("MRCOMBundleMode", [modeToCS(mode)]);
  set("MRCOMBundleUID", [manifest.bundleUID]);
  set("MRCOMFormatVersion", [MRCOM_FORMAT_VERSION]);
  set("MRCOMManifest", [manifestJson]);
  set("MRCOMManifestDigest", [manifestDigest]);
  set("MRCOMDigestAlgorithm", [MRCOM_DIGEST_ALGORITHM]);
  set("MRCOMScene", [bytesToArrayBuffer(sceneEncoded)]);
  set("MRCOMSceneEncoding", [sceneEncoding.toUpperCase()]);
  set("MRCOMSceneLength", [sceneEncoded.byteLength]);
  set("MRCOMSceneDigest", [sceneDigest]);
  set("MRCOMSceneNodeCount", [nodeList.length]);
  set("MRCOMProducer", [options.producer ?? "SlicerLive"]);
  set("MRCOMProducerVersion", [options.producerVersion ?? "0"]);

  if (embedded.length) {
    // One sequence item per blob. The natural mrson chunking IS the fragmentation strategy, so
    // items stay small and there is no archive - docs/MRCOM-SCENE-BUNDLE.md section 5.2.
    const items = embedded.map(({ hash, bytes }) => {
      const item: Record<string, unknown> = {};
      // reservation is per dataset, so each item carries its own creator
      item[creatorKey(block.block)] = { vr: "LO", Value: [MRCOM_CREATOR] };
      const put = (name: string, values: unknown) => {
        const element = MRCOM_BLOB_TAGS[name];
        item[blockKey(block.block, element.offset)] = { vr: element.vr, Value: values };
      };
      // STORED: these bytes are byte-identical to what a blob store would serve, so neither side
      // recompresses. The hash is stored BARE, since LO cannot hold the prefixed name.
      put("MRCOMBlobHash", [hash.replace(/^sha256-/, "")]);
      put("MRCOMBlobLength", [bytes.byteLength]);
      put("MRCOMBlobEncoding", ["STORED"]);
      put("MRCOMBlobData", [bytesToArrayBuffer(bytes)]);
      return item;
    });
    set("MRCOMBlobSequence", items);
    set("MRCOMBlobCount", [embedded.length]);
    set("MRCOMBlobTotalLength", [embeddedBytes]);
  }

  // ---- 8. bytes --------------------------------------------------------------------------------
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const estimate = sceneEncoded.byteLength + embeddedBytes + pixels.pixelData.byteLength;
  if (estimate > maxBytes) {
    throw new Error(
      `MRCOM bundle would be about ${mib(estimate)} MiB, over the ${mib(maxBytes)} MiB cap. ` +
        `A bundle is built as one buffer, so embedding a whole study exhausts memory before it ` +
        `exhausts DICOM - use mode "reference" or "hybrid", or raise maxBytes deliberately.`,
    );
  }

  const bytes = new Uint8Array(dicomDict.write());

  return {
    bytes,
    sopInstanceUID,
    seriesInstanceUID,
    studyInstanceUID,
    manifest,
    mode,
    embeddedBlobs: embedded.length,
    referencedHashes: [...toReference],
    missingBlobs,
    coercions,
    pixels: { rows: pixels.rows, columns: pixels.columns },
  };
}

const mib = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;

const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
const creatorKey = (block: number) => hex4(MRCOM_GROUP) + hex4(block);
const blockKey = (block: number, offset: number) => hex4(MRCOM_GROUP) + hex4((block << 8) | offset);

/** "auto" means hybrid: reference the image series, embed what was authored. */
function resolveMode(request: MrcomModeRequest): MrcomMode {
  return request === "auto" ? "hybrid" : request;
}

function derivationDescription(mode: MrcomMode, nodes: number, series: number): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return `MRCOM mrson scene bundle (${mode}), ${plural(nodes, "node")}, ${
    plural(series, "source series")
  }`;
}
