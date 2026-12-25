// T1: saving a scene back as DICOM - a derived SEG series plus an MRCOM bundle, in a folder.
//
// The whole point of this module is that it is ADDITIVE, so the central assertions are about what
// it did NOT touch: the database it writes beside is byte-identical afterwards, and everything it
// produced is under one new folder.
import { assert, assertEquals } from "../../mrson/assert.ts";
import dcmjs from "../../render/vendor/dcmjs/dcmjs.es.js";
import type { MrsonNode } from "../../render/mrson.ts";
import { sha256Name, utf8Decode, utf8Encode } from "../bytes.ts";
import { memoryDatabaseDirectory, type WritableDirectory } from "../dicomdb/directory.ts";
import { makeDicomSeries, type SyntheticSeries } from "../readers/synthetic-dicom.ts";
import { setDcmjs } from "../dicom/dcmjs.ts";
import { peekMrcomManifest, readMrcomBundle } from "./read.ts";
import { saveSceneToDicom } from "./save-scene.ts";

setDcmjs(dcmjs as never);
// deno-lint-ignore no-explicit-any
const d = dcmjs as any;

const DB_FILE = "ctkDICOM.sql";

interface Fixture {
  series: SyntheticSeries;
  nodes: Record<string, MrsonNode>;
  blobs: Map<string, Uint8Array>;
  labelmap: Uint8Array;
}

/** A scene with a DICOM-sourced image and a painted segmentation over it. */
async function fixture(options: { segments?: number } = {}): Promise<Fixture> {
  const series = makeDicomSeries(d, { uid: "1.2.826.0.1.3680043.8.498.99001" });
  const [nx, ny, nz] = series.dims;
  const labelmap = new Uint8Array(nx * ny * nz);
  for (let k = 1; k <= 2; k++) labelmap.fill(1, k * nx * ny, (k + 1) * nx * ny);
  if ((options.segments ?? 1) > 1) labelmap.fill(2, 4 * nx * ny, 5 * nx * ny);

  const imageChunk = utf8Encode("reconstructed CT chunk");
  const labelChunk = utf8Encode("painted labelmap chunk");
  const imageHash = await sha256Name(imageChunk);
  const labelHash = await sha256Name(labelChunk);

  const nodes: Record<string, MrsonNode> = {
    img1: {
      id: "img1",
      type: "image",
      name: "TestCT",
      dims: series.dims,
      ijkToRAS: series.ijkToRAS,
      zarr: { shape: [nz, ny, nx], chunks: [nz, ny, nx], dtype: "<i2", chunkHashes: { "0.0.0": imageHash } },
      // The provenance that makes the image referenceable rather than embedded.
      dicom: {
        kind: "dicom-series",
        studyInstanceUID: series.studyInstanceUID,
        seriesInstanceUID: series.seriesInstanceUID,
        sopClassUID: series.sopClassUID,
        frameOfReferenceUID: series.frameOfReferenceUID,
        instances: series.sopInstanceUIDs,
      },
      refs: {},
    },
    seg1: {
      id: "seg1",
      type: "segmentation",
      name: "Painted",
      dims: series.dims,
      ijkToRAS: series.ijkToRAS,
      zarr: { shape: [nz, ny, nx], chunks: [nz, ny, nx], dtype: "|u1", chunkHashes: { "0.0.0": labelHash } },
      segments: [
        { labelValue: 1, name: "Left kidney", color: [0.9, 0.3, 0.2], visible: true },
        ...((options.segments ?? 1) > 1
          ? [{ labelValue: 2, name: "Right kidney", color: [0.3, 0.4, 0.9], visible: true }]
          : []),
      ],
      refs: { source: ["img1"] },
    } as unknown as MrsonNode,
  };
  return {
    series,
    nodes,
    blobs: new Map([[imageHash, imageChunk], [labelHash, labelChunk]]),
    labelmap,
  };
}

/** A memory directory holding a (fake) database file, so "did it touch the database" is testable. */
function directory(): { dir: WritableDirectory; files: Record<string, Uint8Array> } {
  const files: Record<string, Uint8Array> = { [DB_FILE]: utf8Encode("SQLite format 3\u0000pretend") };
  return { dir: memoryDatabaseDirectory(files, "TestDB") as WritableDirectory, files };
}

async function save(f: Fixture, dir: WritableDirectory, extra: Record<string, unknown> = {}) {
  return await saveSceneToDicom({
    directory: dir,
    folder: "MRCOM/test",
    nodes: f.nodes,
    blobs: (hash) => Promise.resolve(f.blobs.get(hash) ?? null),
    sourceSeries: [{
      seriesInstanceUID: f.series.seriesInstanceUID,
      sopClassUID: f.series.sopClassUID,
      instances: f.series.buffers,
      sopInstanceUIDs: f.series.sopInstanceUIDs,
    }],
    labelmap: () => Promise.resolve(f.labelmap),
    ...extra,
  });
}

Deno.test("save: writes a SEG, a bundle and a README, and nothing else", async () => {
  const f = await fixture();
  const { dir, files } = directory();
  const before = new Uint8Array(files[DB_FILE]);
  const report = await save(f, dir);

  assertEquals(report.files.map((x) => x.path), [
    "MRCOM/test/segmentation-1.dcm",
    "MRCOM/test/scene.dcm",
    "MRCOM/test/README.txt",
  ]);
  assertEquals(report.files.map((x) => x.kind), ["segmentation", "bundle", "readme"]);
  assertEquals(report.folder, "MRCOM/test");
  assertEquals(report.location, "TestDB/MRCOM/test");
  assert(report.importHint.includes("Import"), report.importHint);

  // The database is untouched, and so is everything outside the new folder.
  assertEquals(files[DB_FILE], before, "ctkDICOM.sql must not be modified");
  assertEquals(
    Object.keys(files).filter((p) => !p.startsWith("MRCOM/test/")),
    [DB_FILE],
    "a save writes only inside its own folder",
  );
});

Deno.test("save: the SEG is a real Segmentation object over the source series", async () => {
  const f = await fixture({ segments: 2 });
  const { dir, files } = directory();
  const report = await save(f, dir);

  assertEquals(report.segmentations.length, 1);
  const seg = report.segmentations[0];
  assertEquals(seg.segments.map((s) => s.name), ["Left kidney", "Right kidney"]);
  assertEquals(seg.studyInstanceUID, f.series.studyInstanceUID, "it lands in the source study");
  assertEquals(report.segmentationSeriesUID, seg.seriesInstanceUID);

  const bytes = files["MRCOM/test/segmentation-1.dcm"];
  const ds = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).dict,
  );
  assertEquals(ds.SOPClassUID, "1.2.840.10008.5.1.4.1.1.66.4");
  assertEquals(ds.Modality, "SEG");
  assertEquals(Number(ds.SeriesNumber), 9702);
  assertEquals(ds.SeriesDescription, "SlicerLive Segmentation");
  assertEquals(Number(ds.NumberOfFrames), 3, "two frames for one segment, one for the other");
});

Deno.test("save: several segmentations share ONE derived SEG series", async () => {
  const f = await fixture();
  // A second segmentation over the same image, as a second painted structure would be.
  f.nodes.seg2 = { ...f.nodes.seg1, id: "seg2", name: "Second" } as MrsonNode;
  const { dir } = directory();
  const report = await save(f, dir);
  assertEquals(report.segmentations.length, 2);
  assertEquals(
    new Set(report.segmentations.map((s) => s.seriesInstanceUID)).size,
    1,
    "one derived series per modality per save (docs/MRCOM-PLAN.md section 3.4)",
  );
  // Distinct instances within it, each numbered.
  assertEquals(new Set(report.segmentations.map((s) => s.sopInstanceUID)).size, 2);
  assertEquals(report.files.filter((x) => x.kind === "segmentation").map((x) => x.path), [
    "MRCOM/test/segmentation-1.dcm",
    "MRCOM/test/segmentation-2.dcm",
  ]);
});

Deno.test("save: the bundle records the source series first, then the SEG series", async () => {
  const f = await fixture();
  const { dir, files } = directory();
  const report = await save(f, dir);

  const bytes = files["MRCOM/test/scene.dcm"];
  const ds = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).dict,
  );
  const series = Array.isArray(ds.ReferencedSeriesSequence)
    ? ds.ReferencedSeriesSequence
    : [ds.ReferencedSeriesSequence];
  // Item 0 is normatively the primary parent: that is what lets a provenance index find a bundle's
  // parent from standard attributes alone.
  assertEquals(series[0].SeriesInstanceUID, f.series.seriesInstanceUID);
  assertEquals(series[1].SeriesInstanceUID, report.segmentationSeriesUID);
  assertEquals(ds.SOPClassUID, "1.2.840.10008.5.1.4.1.1.7", "Secondary Capture");
  assertEquals(ds.Modality, "OT");
  // Composite context from the real instance, never from an index column.
  assertEquals(ds.PatientID, "TEST-1");
  assertEquals(ds.StudyInstanceUID, f.series.studyInstanceUID);
});

Deno.test("save: the bundle still opens on its own, with the painted voxels embedded", async () => {
  const f = await fixture();
  const { dir, files } = directory();
  const report = await save(f, dir);

  const bytes = files["MRCOM/test/scene.dcm"];
  assertEquals((await peekMrcomManifest(bytes)).kind, "mrcom");
  const read = await readMrcomBundle(bytes);
  assertEquals(Object.keys(read.nodes).sort(), ["img1", "seg1"]);
  // Hybrid: the CT chunk is referenced (the archive has it), the painted labelmap travels.
  const labelHash = [...f.blobs.keys()][1];
  const imageHash = [...f.blobs.keys()][0];
  assertEquals(read.blobs.has(labelHash), true, "the painted labelmap is embedded");
  assertEquals(read.blobs.has(imageHash), false, "the CT series is referenced, not duplicated");
  assertEquals(utf8Decode(read.blobs.get(labelHash)!), "painted labelmap chunk");
  assertEquals(report.bundle.mode, "hybrid");
});

Deno.test("save: the README names the files and the import step", async () => {
  const f = await fixture();
  const { dir, files } = directory();
  await save(f, dir);
  const readme = utf8Decode(files["MRCOM/test/README.txt"]);
  assert(readme.includes("DICOM module"), readme.slice(0, 400));
  assert(readme.includes("Import"), "the README has to say what to do");
  assert(readme.includes("segmentation-1.dcm") && readme.includes("scene.dcm"), "it lists the files");
  assert(readme.includes("Left kidney"), "it names the segments");
  assert(
    readme.includes("nothing in the") && readme.includes("was modified"),
    "it says the database was not touched",
  );
});

Deno.test("save: a segmentation that cannot be written loses the SEG, never the scene", async () => {
  const f = await fixture();
  const { dir, files } = directory();
  const report = await saveSceneToDicom({
    directory: dir,
    folder: "MRCOM/test",
    nodes: f.nodes,
    blobs: (hash) => Promise.resolve(f.blobs.get(hash) ?? null),
    sourceSeries: [{
      seriesInstanceUID: f.series.seriesInstanceUID,
      instances: f.series.buffers,
    }],
    // An empty labelmap: every segment is empty, so writeDicomSeg refuses.
    labelmap: () => Promise.resolve(new Uint8Array(f.labelmap.length)),
  });
  assertEquals(report.segmentations, []);
  assert(
    report.notes.some((n) => n.includes("nothing to write") && n.includes("still embedded")),
    report.notes.join(" | "),
  );
  // The bundle was still written, so the user keeps their work.
  assertEquals(report.files.map((x) => x.kind), ["bundle", "readme"]);
  assertEquals((await peekMrcomManifest(files["MRCOM/test/scene.dcm"])).kind, "mrcom");
});

Deno.test("save: with no labelmap getter the segmentations are reported, not silently dropped", async () => {
  const f = await fixture();
  const { dir } = directory();
  const report = await saveSceneToDicom({
    directory: dir,
    folder: "MRCOM/test",
    nodes: f.nodes,
    blobs: (hash) => Promise.resolve(f.blobs.get(hash) ?? null),
    sourceSeries: [{ seriesInstanceUID: f.series.seriesInstanceUID, instances: f.series.buffers }],
  });
  assertEquals(report.segmentations, []);
  assert(report.notes.some((n) => n.includes("no labelmap getter")), report.notes.join(" | "));
});

Deno.test("save: without the source instances it refuses, and says why", async () => {
  const f = await fixture();
  const { dir } = directory();
  let message = "";
  try {
    await saveSceneToDicom({
      directory: dir,
      nodes: f.nodes,
      sourceSeries: [],
      labelmap: () => Promise.resolve(f.labelmap),
    });
  } catch (error) {
    message = (error as Error).message;
  }
  assert(message.includes("needs the source series' instances"), message);
  assert(message.includes("index text"), "it should say why an index column will not do");
});

Deno.test("save: the default folder is a timestamp, so two saves never collide", async () => {
  const f = await fixture();
  const { dir } = directory();
  const report = await saveSceneToDicom({
    directory: dir,
    nodes: f.nodes,
    blobs: (hash) => Promise.resolve(f.blobs.get(hash) ?? null),
    sourceSeries: [{ seriesInstanceUID: f.series.seriesInstanceUID, instances: f.series.buffers }],
    labelmap: () => Promise.resolve(f.labelmap),
  });
  assert(/^MRCOM\/\d{8}-\d{6}$/.test(report.folder), report.folder);
});

Deno.test("save: terminology supplied by the caller reaches the SEG", async () => {
  const f = await fixture();
  const { dir, files } = directory();
  await save(f, dir, {
    terminology: () => ({
      category: { scheme: "SCT", value: "123037004", meaning: "Anatomical Structure" },
      type: { scheme: "SCT", value: "64033007", meaning: "Kidney" },
    }),
  });
  const bytes = files["MRCOM/test/segmentation-1.dcm"];
  const ds = d.data.DicomMetaDictionary.naturalizeDataset(
    d.data.DicomMessage.readFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)).dict,
  );
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v) as Record<string, unknown>;
  const segment = one(ds.SegmentSequence);
  assertEquals(one(segment.SegmentedPropertyTypeCodeSequence).CodeValue, "64033007");
  assertEquals(one(segment.SegmentedPropertyCategoryCodeSequence).CodeMeaning, "Anatomical Structure");
});
