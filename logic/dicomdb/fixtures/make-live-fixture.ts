// Build a REAL ctkDICOMDatabase: CTK's own 0.8.1 schema, with actual DICOM instances in it.
//
//   deno run -A logic/dicomdb/fixtures/make-live-fixture.ts <outdir> [--anisotropic] [--real-layout]
//
// Two uses. The T3 browser test needs a database whose instances reconstruct into a volume, which
// the committed Python fixture deliberately does not have (its instance files are stubs, because a
// committed fixture should be small and the SQLite reader's tests do not need pixels). And it is a
// throwaway database to try render/demos/mrcom.html on, or to open in Slicer's DICOM module, with
// no patient data anywhere near it.
//
// Written with node:sqlite - the same engine SlicerAlbula's Deno server uses - so the file is
// produced by SQLite itself rather than by the reader under test.
//
// The layout is ctkDICOMDatabase's own, with UseShortStoragePath (the default) hashed paths:
//   <outdir>/ctkDICOM.sql
//   <outdir>/ctkDICOMTagCache.sql
//   <outdir>/dicom/<md5(studyUID)[0:8]>/<md5(seriesUID)[0:8]>/<md5(sopUID)>.dcm

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import dcmjs from "../../../render/vendor/dcmjs/dcmjs.es.js";
import { makeDicomSeries, type SyntheticSeries } from "../../readers/synthetic-dicom.ts";

const md5 = (value: string) => createHash("md5").update(value).digest("hex");
const short = (value: string) => md5(value).slice(0, 8);

const SCHEMA = await Deno.readTextFile(
  new URL("./ctk-schema-0.8.1.sql", import.meta.url).pathname,
);

/** The column presentation CTK's own browser reads; a handful, enough for a UI to have something. */
const DISPLAY_PROPERTIES: [string, string, string, number, number, string][] = [
  ["Patients", "DisplayedPatientsName", "Patient name", 1, 1, '{"resizeMode":"stretch"}'],
  ["Patients", "PatientID", "Patient ID", 1, 2, '{"resizeMode":"resizeToContents"}'],
  ["Studies", "StudyDescription", "Study", 1, 1, '{"resizeMode":"stretch"}'],
  ["Studies", "StudyDate", "Date", 1, 2, '{"resizeMode":"resizeToContents","sort":"descending"}'],
  ["Series", "SeriesDescription", "Series", 1, 1, '{"resizeMode":"stretch"}'],
  ["Series", "Modality", "Modality", 1, 2, '{"resizeMode":"resizeToContents"}'],
  ["Series", "DisplayedCount", "Count", 1, 3, '{"resizeMode":"resizeToContents"}'],
];

export interface LiveFixtureSeries {
  series: SyntheticSeries;
  modality: string;
  description: string;
  /** Paths of the instance files, relative to the database directory. */
  files: string[];
}

export interface LiveFixture {
  root: string;
  /** Where ctkDICOM.sql ended up, relative to the root. */
  databaseSubdir: string;
  patientID: string;
  patientName: string;
  studyInstanceUID: string;
  series: LiveFixtureSeries[];
}

export interface LiveFixtureOptions {
  /**
   * Anisotropic in-plane PixelSpacing, i.e. row spacing != column spacing. OFF by default.
   *
   * Turning it on reproduces an ITK bug rather than exercising ours: `DCMTKFileReader::GetSpacing`
   * swaps PixelSpacing into (column, row) order correctly and then, when it cannot find all three
   * spacings - which means a series with no SpacingBetweenSlices (0018,0088), i.e. most plain CT
   * and MR - falls through to the end of the function and overwrites the swap. Slicer reaches it
   * through the DCMTK reader approach, and through the default "GDCM with DCMTK fallback" whenever
   * GDCM declines a series. Square pixels hide it completely, which is why it has survived.
   * docs/MRCOM-PLAN.md section 4b has the measurements.
   */
  anisotropic?: boolean;
  /** Columns/rows per instance. Default 24. */
  size?: number;
  /** Instances per series. Default 8. */
  slices?: number;
  patientName?: string;
  patientID?: string;
  /** Root UID. Default is time-based, so two fixtures never collide in one database. */
  uid?: string;
  /**
   * Put ctkDICOM.sql in this subdirectory rather than at the root. The common real layout is
   * `<root>/database/ctkDICOM.sql` beside `<root>/dicom/`, and granting `<root>` is what makes
   * both reachable at once.
   */
  databaseSubdir?: string;
  /**
   * Store ABSOLUTE paths in Images.Filename, as ctkDICOMDatabase does when files were indexed in
   * place rather than copied. The files are still written inside the root, so an adapter that
   * follows the tail of the path can reach them and one that refuses absolutes cannot.
   */
  absolutePaths?: boolean;
}

/**
 * Write a ctkDICOMDatabase with real instances.
 *
 * @param root the directory to write into; created if missing
 * @param options see LiveFixtureOptions
 * @returns what was written, with the UIDs a caller needs to open a series
 */
export async function makeLiveFixture(
  root: string,
  options: LiveFixtureOptions = {},
): Promise<LiveFixture> {
  const size = options.size ?? 24;
  const slices = options.slices ?? 8;
  const uid = options.uid ?? "1.2.826.0.1.3680043.8.498." + Date.now();
  const patientName = options.patientName ?? "SlicerLive^Fixture^^^";
  const patientID = options.patientID ?? "SL-FIXTURE-1";
  const spacing: [number, number] = options.anisotropic ? [0.8, 0.5] : [0.7, 0.7];

  const subdir = (options.databaseSubdir ?? "").replace(/^\/+|\/+$/g, "");
  const databaseDir = subdir ? `${root}/${subdir}` : root;
  await Deno.mkdir(databaseDir, { recursive: true });
  const databasePath = `${databaseDir}/ctkDICOM.sql`;
  const cachePath = `${databaseDir}/ctkDICOMTagCache.sql`;
  for (const path of [databasePath, cachePath]) {
    try {
      await Deno.remove(path);
    } catch {
      // not there yet, which is the normal case
    }
  }

  // Two series in ONE study, so a browser has a list to show and a save has a primary parent.
  const specs = [
    { modality: "CT", description: "Axial CT", suffix: "1" },
    { modality: "MR", description: "T1 SAG", suffix: "2" },
  ];
  const study = `${uid}.9999`;
  const built: LiveFixtureSeries[] = [];
  for (const spec of specs) {
    const series = makeDicomSeries(dcmjs as never, {
      uid: `${uid}.${spec.suffix}`,
      studyInstanceUID: study,
      frameOfReferenceUID: `${uid}.9998`,
      nx: size,
      ny: size,
      slices,
      pixelSpacing: spacing,
      modality: spec.modality,
      seriesDescription: spec.description,
      patientName,
      patientID,
      // A recognisable pattern: a bright cube in the middle of a dark volume, so a threshold
      // effect in the segment editor has something to find.
      voxel: (k, p) => {
        const x = p % size, y = Math.floor(p / size);
        const inside = k > slices / 4 && k < (slices * 3) / 4 &&
          x > size / 4 && x < (size * 3) / 4 && y > size / 4 && y < (size * 3) / 4;
        return inside ? 900 : -900;
      },
    });
    const files: string[] = [];
    for (const [index, buffer] of series.buffers.entries()) {
      const relative = `dicom/${short(study)}/${short(series.seriesInstanceUID)}/${
        md5(series.sopInstanceUIDs[index])
      }.dcm`;
      // The files always live under the root; only what the DATABASE records about them changes.
      await Deno.mkdir(`${root}/${relative.slice(0, relative.lastIndexOf("/"))}`, { recursive: true });
      await Deno.writeFile(`${root}/${relative}`, new Uint8Array(buffer));
      files.push(options.absolutePaths ? `${root}/${relative}` : relative);
    }
    built.push({ series, modality: spec.modality, description: spec.description, files });
  }

  const database = new DatabaseSync(databasePath);
  database.exec(SCHEMA);
  const properties = database.prepare("INSERT INTO ColumnDisplayProperties VALUES (?,?,?,?,?,?)");
  for (const row of DISPLAY_PROPERTIES) properties.run(...row);

  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  database.prepare(
    "INSERT INTO Patients (PatientsName, PatientID, PatientsBirthDate, PatientsSex," +
      " InsertTimestamp, DisplayedPatientsName, DisplayedNumberOfStudies, DisplayedLastStudyDate)" +
      " VALUES (?,?,?,?,?,?,?,?)",
  ).run(patientName, patientID, "19700101", "O", now, "SlicerLive, Fixture", 1, "20261031");

  database.prepare(
    "INSERT INTO Studies (StudyInstanceUID, PatientsUID, StudyID, StudyDate, StudyTime," +
      " StudyDescription, AccessionNumber, ModalitiesInStudy, InstitutionName, InsertTimestamp," +
      " DisplayedNumberOfSeries) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    study,
    1,
    "S1",
    "20261031",
    "120000",
    "SlicerLive fixture study",
    "ACC1",
    built.map((b) => b.modality).join("\\"),
    "Nowhere",
    now,
    built.length,
  );

  const insertSeries = database.prepare(
    "INSERT INTO Series (SeriesInstanceUID, StudyInstanceUID, SeriesNumber, SeriesDate," +
      " SeriesTime, SeriesDescription, Modality, BodyPartExamined, FrameOfReferenceUID," +
      " InsertTimestamp, DisplayedCount, DisplayedSize, DisplayedNumberOfFrames)" +
      " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const insertImage = database.prepare(
    "INSERT INTO Images (SOPInstanceUID, Filename, URL, SeriesInstanceUID, InsertTimestamp)" +
      " VALUES (?,?,?,?,?)",
  );
  const cache = new DatabaseSync(cachePath);
  cache.exec(
    "CREATE TABLE TagCache (SOPInstanceUID, Tag, Value, PRIMARY KEY (SOPInstanceUID, Tag))",
  );
  const insertTag = cache.prepare("INSERT OR REPLACE INTO TagCache VALUES (?,?,?)");

  for (const [index, item] of built.entries()) {
    insertSeries.run(
      item.series.seriesInstanceUID,
      study,
      index + 1,
      "20261031",
      "120000",
      item.description,
      item.modality,
      "PHANTOM",
      item.series.frameOfReferenceUID,
      now,
      item.series.buffers.length,
      `${size}x${size}`,
      1,
    );
    for (const [i, sop] of item.series.sopInstanceUIDs.entries()) {
      insertImage.run(sop, item.files[i], null, item.series.seriesInstanceUID, now);
      // ctkDICOMDatabase upper-cases a tag before caching it.
      insertTag.run(sop, "0008,0060", item.modality);
      insertTag.run(sop, "0020,0013", String(i + 1));
    }
  }
  database.prepare("INSERT INTO Directories VALUES (?)").run("dicom");
  database.close();
  cache.close();

  return { root, databaseSubdir: subdir, patientID, patientName, studyInstanceUID: study, series: built };
}

if (import.meta.main) {
  const args = Deno.args.filter((a) => !a.startsWith("--"));
  const root = args[0];
  if (!root) {
    console.error(
      "usage: deno run -A logic/dicomdb/fixtures/make-live-fixture.ts <outdir> [--anisotropic]",
    );
    Deno.exit(2);
  }
  const fixture = await makeLiveFixture(root, {
    anisotropic: Deno.args.includes("--anisotropic"),
    // --real-layout reproduces what a database in the field looks like: ctkDICOM.sql in a
    // `database` subdirectory beside the dicom tree, with absolute paths in Images.Filename.
    ...(Deno.args.includes("--real-layout")
      ? { databaseSubdir: "database", absolutePaths: true }
      : {}),
  });
  const where = fixture.databaseSubdir ? `${fixture.root}/${fixture.databaseSubdir}` : fixture.root;
  console.log(`wrote ${where}/ctkDICOM.sql`);
  for (const item of fixture.series) {
    console.log(
      `  ${item.modality.padEnd(3)} ${item.description.padEnd(12)} ` +
        `${item.series.buffers.length} instance(s)  ${item.series.seriesInstanceUID}`,
    );
  }
  console.log(`\nTry it:  render/demos/mrcom.html  (Open database… -> ${fixture.root})`);
  console.log(`Or in Slicer: DICOM module -> Import -> ${fixture.root}`);
}
