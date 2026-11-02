// T3: the MRCOM proof of concept, end to end in a real browser.
//
// Browse a ctkDICOMDatabase, open a series, segment it, save the scene back as DICOM, and read the
// bundle again - the whole flow the user asked for, driven through the page's own hooks.
//
// The database is a REAL one (logic/dicomdb/fixtures/make-live-fixture.ts: CTK's 0.8.1 schema
// written by SQLite, with instances that reconstruct into a volume) served over HTTP by
// harness/dicomdb-server.ts. File System Access needs a user gesture CDP cannot synthesise, so the
// page is opened with ?db=&dbwrite=1 - which is the same path a Firefox or Safari user takes, and
// means this test exercises the shipped adapter rather than a stub.
//
// What is asserted beyond "it ran": the saved SEG is read back HERE, in Deno, with raw dcmjs, and
// its frames are compared against the labelmap the page painted. A browser test that only checks
// the page's own report would pass on a writer that wrote nothing.
import { assert, assertEquals } from "jsr:@std/assert@1";
import dcmjs from "../render/vendor/dcmjs/dcmjs.es.js";
import { CDP } from "./cdp.ts";
import { waitReady } from "./ready.ts";
import { makeLiveFixture } from "../logic/dicomdb/fixtures/make-live-fixture.ts";
import { serveDirectory } from "./dicomdb-server.ts";

const BASE = Deno.env.get("SL_PAGE_BASE") ?? "http://localhost:8130/";
let chrome = false;
try {
  await CDP.targets();
  chrome = true;
} catch { /* no browser */ }

// deno-lint-ignore no-explicit-any
const d = dcmjs as any;

interface SavedReport {
  folder: string;
  location: string;
  files: { path: string; bytes: number; kind: string; seriesInstanceUID?: string }[];
  notes: string[];
  mode: string;
  segmentations: {
    sopInstanceUID: string;
    seriesInstanceUID: string;
    numberOfFrames: number;
    segments: { name: string; voxels: number; frames: number }[];
  }[];
  bundle: {
    sopInstanceUID: string;
    studyInstanceUID: string;
    embeddedBlobs: number;
    referencedHashes: number;
    bytes: number;
    pixels: { rows: number; columns: number };
  };
}

Deno.test({
  name: "mrcom: browse a local database, segment, save back as DICOM, read it again",
  ignore: !chrome,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: "mrcom-t3-" });
    const fixture = await makeLiveFixture(root, { size: 24, slices: 8 });
    const server = serveDirectory(root, { write: true });
    const page = `${BASE}mrcom.html?db=${encodeURIComponent(server.url)}&dbwrite=1`;
    const cdp = await CDP.openTab(page);
    try {
      await waitReady(cdp, 60000);

      // --- the database opened, over HTTP, with write access ---------------------------------
      // ?db= opens it asynchronously at panel registration, so wait for it rather than race.
      await cdp.waitForValue<boolean>(`!!window.__dicomDatabaseInfo()`, (v) => v, 30000);
      const info = await cdp.evalJson<{ schema: string; supported: boolean; writable: boolean; tagCache: boolean }>(
        `window.__dicomDatabaseInfo()`,
      );
      assertEquals(info.schema, "0.8.1", "CTK's real schema version");
      assert(info.supported, "the adapter claims support for it");
      assert(info.writable, "?dbwrite=1 made it writable");
      assert(info.tagCache, "ctkDICOMTagCache.sql was found beside it");

      const patients = await cdp.evalJson<{ displayedName: string; patientID: string; studyCount: number }[]>(
        `await window.__dicomPatients()`,
      );
      assertEquals(patients.length, 1);
      assertEquals(patients[0].patientID, fixture.patientID);
      assertEquals(patients[0].displayedName, "SlicerLive, Fixture", "ctk's Displayed* column is used");

      const series = await cdp.evalJson<{ seriesInstanceUID: string; modality: string; instanceCount: number }[]>(
        `await window.__dicomSeries(${JSON.stringify(fixture.studyInstanceUID)})`,
      );
      assertEquals(series.map((s) => s.modality), ["CT", "MR"], "both series of the study");

      // Opening the whole STUDY opens every image series in it, which is the other half of
      // "browse a database and open studies from there".
      const study = await cdp.eval<{ seriesInstanceUID: string; imageId: string }[]>(
        `return await window.__openDicomStudy(${JSON.stringify(fixture.studyInstanceUID)});`,
      );
      assertEquals(
        study.map((s) => s.seriesInstanceUID).sort(),
        fixture.series.map((s) => s.series.seriesInstanceUID).sort(),
        "both series of the study are in the scene",
      );

      // --- open the CT series into the scene --------------------------------------------------
      const ct = fixture.series[0].series;
      const opened = await cdp.eval<{ imageId: string; instances: number }>(
        `return await window.__openDicomSeries(${JSON.stringify(ct.seriesInstanceUID)});`,
      );
      assert(opened, "the series opened");
      assertEquals(opened.instances, 8, "every instance was read from the database");
      const stats = await cdp.evalJson<{ dims: number[]; ijkToRAS: number[] }>(
        `(() => { const n = window.__views.live.nodes.get(${JSON.stringify(opened.imageId)});
                  return { dims: n.dims, ijkToRAS: n.ijkToRAS }; })()`,
      );
      assertEquals(stats.dims, [24, 24, 8]);
      // The reconstruction's own geometry, not something the panel invented.
      assertEquals(stats.ijkToRAS.slice(0, 4), ct.ijkToRAS.slice(0, 4));

      // The provenance that makes reference mode possible has to be on the node.
      const provenance = await cdp.evalJson<{ kind: string; seriesInstanceUID: string; instances: string[] }>(
        `window.__views.live.nodes.get(${JSON.stringify(opened.imageId)}).dicom`,
      );
      assertEquals(provenance.kind, "dicom-series");
      assertEquals(provenance.seriesInstanceUID, ct.seriesInstanceUID);
      assertEquals(provenance.instances.length, 8, "the instances, in reconstruction order");

      // --- segment it ------------------------------------------------------------------------
      const seg = await cdp.eval<{ segId: string; segment: number }>(
        `return await window.__createSegmentation(${JSON.stringify(opened.imageId)});`,
      );
      // The fixture's bright cube is at +900 against a -900 background, so a threshold finds it.
      const effect = await cdp.eval<{ voxels: number }>(
        `return await window.__applyEffect(${JSON.stringify(seg.segId)}, "threshold", { segment: 1, lower: 100, upper: 2000 });`,
      );
      assert(effect.voxels > 0, `the threshold painted something (${effect.voxels} voxels)`);

      // --- who is doing the work ----------------------------------------------------------------
      // Ground truth from several experts has to carry its own attribution, so the save path
      // stamps it. Set it the way the panel does.
      // The harness runs in a persistent Chrome profile, so clear it rather than assume it is new.
      await cdp.eval(
        `localStorage.removeItem("sl.annotator"); return window.__setProvenance({ family: "", given: "", suffix: "", orcid: "", institution: "", department: "", protocolId: "", siteId: "", subjectId: "" });`,
      );
      const gapsBefore = await cdp.evalJson<string[]>(`window.__provenanceGaps()`);
      assert(gapsBefore.length > 0, `an empty profile is incomplete, and says so: ${gapsBefore}`);
      await cdp.eval(`return window.__setProvenance(${
    JSON.stringify({
      family: "Doe",
      given: "Jane",
      suffix: "MD",
      orcid: "0000-0002-1825-0097",
      institution: "Brigham and Women's Hospital",
      department: "Radiology",
      protocolId: "LNQ-2026",
      siteId: "BWH",
      subjectId: "LNQ-0042",
    })
  });`);
      assertEquals(await cdp.evalJson<string[]>(`window.__provenanceGaps()`), []);

      // --- capture the views ------------------------------------------------------------------
      // A WebGPU grab is only reliable inside a rendered frame (render/capture.ts), and a blank
      // one would silently become a flat placeholder in the bundle, so check it explicitly.
      const grab = await cdp.eval<{ width: number; height: number; blank: string[] }>(
        `return await window.__mrcomCapture();`,
      );
      assertEquals(grab.blank, [], `the capture came back with warnings: ${grab.blank.join("; ")}`);
      assert(grab.width > 100 && grab.height > 100, `a real-sized capture (${grab.width}x${grab.height})`);

      // --- save it back ----------------------------------------------------------------------
      const report = await cdp.eval<SavedReport>(
        `return await window.__mrcomSave({ folder: "MRCOM/t3" });`,
      );
      assert(report, "the save returned a report");
      // Notes carry anything that could not be written, so they are the first thing to look at.
      assertEquals(report.notes, [], `the save reported: ${report.notes.join(" | ")}`);
      assertEquals(report.files.map((f) => f.kind), ["segmentation", "bundle", "readme"]);
      assertEquals(report.mode, "hybrid", "auto references the archive's images, embeds the rest");
      assertEquals(report.segmentations.length, 1);
      assertEquals(report.segmentations[0].segments.length, 1);
      assertEquals(
        report.segmentations[0].segments[0].voxels,
        effect.voxels,
        "the SEG holds exactly the voxels the effect painted",
      );
      assertEquals(
        [report.bundle.pixels.columns, report.bundle.pixels.rows],
        [grab.width, grab.height],
        "the bundle carries the capture, not a placeholder",
      );
      assert(report.bundle.referencedHashes > 0, "the CT chunks are referenced, not duplicated");

      // The files really arrived through PUT, in the folder asked for.
      assertEquals(
        server.written.filter((p) => p.startsWith("MRCOM/t3/")).sort(),
        ["MRCOM/t3/README.txt", "MRCOM/t3/scene.dcm", "MRCOM/t3/segmentation-1.dcm"],
      );

      // --- the bundle reads back into the page ------------------------------------------------
      const peek = await cdp.eval<{ kind: string; manifest: { mode: string; scene: { nodes: number } } }>(
        `return await window.__mrcomPeek("MRCOM/t3/scene.dcm");`,
      );
      assertEquals(peek.kind, "mrcom");
      assert(peek.manifest.scene.nodes > 0, "the manifest counts the scene's nodes");
      const before = await cdp.evalJson<number>(`window.__views.live.nodes.size`);
      const reopened = await cdp.eval<{ bytes: number }>(
        `return await window.__mrcomOpenSaved("MRCOM/t3/scene.dcm");`,
      );
      assert(reopened.bytes > 0, "the saved bundle was read back");
      const after = await cdp.evalJson<number>(`window.__views.live.nodes.size`);

      // The bundle references the CT rather than carrying it, so opening it had to fetch the
      // instances back out of the database and re-reconstruct them. The status line reports what
      // the resolver did; a reference left unresolved would say so.
      const status = await cdp.evalJson<string>(
        `document.getElementById("status")?.textContent ?? ""`,
      );
      console.log(`  reopen status: ${status}`);
      assert(status.includes("referenced"), `the bundle is reference-mode: ${status}`);
      assert(
        !status.includes("voxelDigest") && !status.includes("not found"),
        `resolution should be clean: ${status}`,
      );
      assert(
        after > before,
        `loading the bundle ADDS nodes rather than clearing the scene (${before} -> ${after})`,
      );

      // --- and the SEG is verified HERE, independently of what the page reported ----------
      const segBytes = await Deno.readFile(`${root}/MRCOM/t3/segmentation-1.dcm`);
      const dataset = d.data.DicomMetaDictionary.naturalizeDataset(
        d.data.DicomMessage.readFile(
          segBytes.buffer.slice(segBytes.byteOffset, segBytes.byteOffset + segBytes.byteLength),
        ).dict,
      );
      assertEquals(dataset.SOPClassUID, "1.2.840.10008.5.1.4.1.1.66.4", "Segmentation Storage");
      assertEquals(dataset.Modality, "SEG");
      assertEquals(Number(dataset.Rows), 24);
      assertEquals(Number(dataset.Columns), 24);
      assertEquals(dataset.StudyInstanceUID, fixture.studyInstanceUID, "it lands in the source study");

      // The attribution is on the SEG, in standard attributes - which is what survives a
      // de-identifier, unlike anything in the private block.
      assertEquals(String(dataset.ContentCreatorName), "Doe^Jane^^^MD");
      assertEquals(dataset.InstitutionName, "Brigham and Women's Hospital");
      assertEquals(dataset.ClinicalTrialProtocolID, "LNQ-2026");
      assertEquals(dataset.ClinicalTrialSubjectID, "LNQ-0042");
      const identification = (Array.isArray(dataset.ContentCreatorIdentificationCodeSequence)
        ? dataset.ContentCreatorIdentificationCodeSequence[0]
        : dataset.ContentCreatorIdentificationCodeSequence) as Record<string, unknown>;
      const person = (Array.isArray(identification.PersonIdentificationCodeSequence)
        ? identification.PersonIdentificationCodeSequence[0]
        : identification.PersonIdentificationCodeSequence) as Record<string, unknown>;
      // The URN is 37 characters, so DICOM pads it to even length with a trailing space (PS3.5).
      // pydicom strips that on read; dcmjs does not, so trim before comparing.
      assertEquals(
        String(person.URNCodeValue).trim(),
        "https://orcid.org/0000-0002-1825-0097",
      );
      // Count the on bits: this is the number the page reported, arrived at independently.
      let pixelData = dataset.PixelData;
      if (Array.isArray(pixelData)) pixelData = pixelData[0];
      const bits = new Uint8Array(pixelData as ArrayBuffer);
      let on = 0;
      const total = Number(dataset.NumberOfFrames) * 24 * 24;
      for (let i = 0; i < total; i++) if ((bits[i >> 3] >> (i & 7)) & 1) on++;
      assertEquals(on, effect.voxels, "the SEG's bits are the painted voxels");

      // And the bundle on disk is an MRCOM bundle to a stranger's DICOM reader too.
      const bundleBytes = await Deno.readFile(`${root}/MRCOM/t3/scene.dcm`);
      const bundle = d.data.DicomMessage.readFile(
        bundleBytes.buffer.slice(bundleBytes.byteOffset, bundleBytes.byteOffset + bundleBytes.byteLength),
      );
      const block = d.data.findPrivateBlock(bundle.dict, 0x4d43, "MRCOM.MRSON.1");
      assert(block, "the MRCOM private block is findable by creator");
      const naturalized = d.data.DicomMetaDictionary.naturalizeDataset(bundle.dict);
      assertEquals(naturalized.SOPClassUID, "1.2.840.10008.5.1.4.1.1.7", "Secondary Capture");
      const referenced = Array.isArray(naturalized.ReferencedSeriesSequence)
        ? naturalized.ReferencedSeriesSequence
        : [naturalized.ReferencedSeriesSequence];
      // Item 0 is normatively the primary parent, and with two series loaded it has to be the one
      // the segmentation was drawn on - not merely the last one opened.
      assertEquals(
        referenced[0].SeriesInstanceUID,
        ct.seriesInstanceUID,
        "item 0 is the series the segmentation was drawn on",
      );
      assertEquals(
        referenced.length,
        3,
        "both source series and the derived SEG series are all recorded",
      );

      // Nothing touched the database itself.
      assert(
        !server.written.some((p) => p.includes("ctkDICOM")),
        `a save must never write the database: ${server.written.join(", ")}`,
      );
    } finally {
      await cdp.closeTab();
      await server.close();
    }
  },
});
