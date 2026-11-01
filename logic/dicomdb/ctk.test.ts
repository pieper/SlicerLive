// T1: the ctkDICOMDatabase adapter, against the committed synthetic database.
//
// The fixture is written by SQLite with CTK's real 0.8.1 schema (fixtures/make-fixture.py), so these
// tests pin the column names and the awkward rows a real database contains: a patient with a caret
// name and a NULL birth date, an instance stored by ABSOLUTE path, an instance with only a URL, and
// a series whose DisplayedCount disagrees with its Images row count because of those two.
import { assert, assertEquals } from "../../mrson/assert.ts";
import { denoDatabaseDirectory, memoryDatabaseDirectory, readOnly } from "./directory.ts";
import { makeLiveFixture } from "./fixtures/make-live-fixture.ts";
import {
  CTK_DATABASE_FILE,
  CTK_TAG_CACHE_FILE,
  humanReadablePatientName,
  locationOf,
  openCtkDicomDatabase,
} from "./ctk.ts";

const FIXTURES = new URL("./fixtures/db/", import.meta.url).pathname;
const ROOT = "1.2.826.0.1.3680043.8.498.11111";

/** The repo's throw idiom (logic/mrcom/read.test.ts): assert on the message, not just the throw. */
async function refusal(body: () => Promise<unknown>): Promise<string> {
  try {
    await body();
  } catch (error) {
    return String((error as Error).message);
  }
  throw new Error("expected a refusal, but the call succeeded");
}

const open = () => openCtkDicomDatabase(denoDatabaseDirectory(FIXTURES));

Deno.test("ctk: opens the fixture and reports its schema", async () => {
  const db = await open();
  assertEquals(db.schemaVersion(), "0.8.1");
  assertEquals(db.isSupportedSchema(), true);
  assertEquals(db.hasTagCache(), true);
  assert(db.describe().endsWith("/fixtures/db/"), db.describe());
});

Deno.test("ctk: patients carry both the raw PN and ctk's displayed name", async () => {
  const patients = await (await open()).patients();
  assertEquals(patients.length, 2);

  assertEquals(patients[0].patientUID, "1");
  assertEquals(patients[0].patientID, "CT-001");
  assertEquals(patients[0].patientName, "PHANTOM^CT^^^");
  assertEquals(patients[0].displayedName, "Phantom, CT");
  assertEquals(patients[0].patientBirthDate, "19700101");
  assertEquals(patients[0].patientSex, "M");
  assertEquals(patients[0].studyCount, 2);
  assertEquals(patients[0].displayedLastStudyDate, "20231115");

  // A caret name with an apostrophe and a non-ASCII character, and no birth date at all.
  assertEquals(patients[1].patientName, "O'Brien^Máire^^Dr.^");
  assertEquals(patients[1].displayedName, "O'Brien, Máire (Dr.)");
  assertEquals(patients[1].patientBirthDate, null, "a NULL birth date stays null, not \"\"");
  assertEquals(patients[1].studyCount, 1);
});

Deno.test("ctk: studies filter by patient and split ModalitiesInStudy", async () => {
  const db = await open();
  assertEquals((await db.studies()).length, 3);

  const first = await db.studies("1");
  assertEquals(first.map((s) => s.studyInstanceUID), [`${ROOT}.1`, `${ROOT}.2`]);
  assertEquals(first[0].studyDescription, "CT CHEST");
  assertEquals(first[0].studyDate, "20231101");
  assertEquals(first[0].accessionNumber, "ACC1");
  assertEquals(first[0].institutionName, "Test Hospital");
  // ctk stores DICOM multiplicity backslash-separated; a browser needs the list.
  assertEquals(first[0].modalitiesInStudy, ["CT", "SEG"]);
  assertEquals(first[0].seriesCount, 2);
  assertEquals(first[1].modalitiesInStudy, ["CT"]);

  assertEquals((await db.studies("2")).map((s) => s.studyInstanceUID), [`${ROOT}.3`]);
  assertEquals(await db.studies("nosuch"), []);
});

Deno.test("ctk: series carry the Displayed* columns the browser shows", async () => {
  const db = await open();
  const series = await db.series(`${ROOT}.1`);
  assertEquals(series.length, 2);
  assertEquals(series.map((s) => s.modality), ["CT", "SEG"]);
  assertEquals(series[0].seriesInstanceUID, `${ROOT}.1.1`);
  assertEquals(series[0].seriesNumber, 1);
  assertEquals(series[0].seriesDescription, "Axial CT");
  assertEquals(series[0].bodyPartExamined, "CHEST");
  assertEquals(series[0].frameOfReferenceUID, `${ROOT}.1.for`);
  assertEquals(series[0].instanceCount, 5);
  assertEquals(series[0].displayedSize, "512x512");
  assertEquals(series[0].displayedNumberOfFrames, 1);
  assertEquals((await db.series()).length, 4);
});

Deno.test("ctk: hierarchy counts agree with the denormalized columns", async () => {
  const db = await open();
  for (const patient of await db.patients()) {
    const studies = await db.studies(patient.patientUID);
    assertEquals(studies.length, patient.studyCount, `studies of ${patient.patientID}`);
    for (const study of studies) {
      const series = await db.series(study.studyInstanceUID);
      assertEquals(series.length, study.seriesCount, `series of ${study.studyInstanceUID}`);
    }
  }
});

Deno.test("ctk: instances resolve to a relative path and read back", async () => {
  const db = await open();
  const instances = await db.instances(`${ROOT}.1.1`);
  assertEquals(instances.length, 5);
  assertEquals(instances[0].sopInstanceUID, `${ROOT}.1.1.1`);
  assertEquals(instances[0].location.kind, "relative");
  // Hashed storage: UseShortStoragePath defaults to true, so the path is MD5-derived and must come
  // from Images.Filename rather than be reconstructed.
  const location = instances[0].location;
  assert(location.kind === "relative" && /^dicom\/[0-9a-f]{8}\/[0-9a-f]{8}\/[0-9a-f]{32}\.dcm$/
    .test(location.path), JSON.stringify(location));

  const bytes = await db.readInstance(`${ROOT}.1.1.1`);
  assert(bytes, "the instance file is reachable");
  assertEquals(new TextDecoder().decode(bytes!.subarray(128, 132)), "DICM");
  assertEquals(await db.readInstance("1.2.3.not.here"), null);
});

Deno.test("ctk: an absolutely-stored instance is reported, not silently dropped", async () => {
  const db = await open();
  // The MR series holds 4 copied instances plus one indexed in place and one URL-only, which is
  // why DisplayedCount (4) is less than the Images row count (6). Both of the odd ones have to be
  // visible to a caller, with their unreachability explicit.
  const instances = await db.instances(`${ROOT}.3.1`);
  assertEquals(instances.length, 6);
  assertEquals((await db.series(`${ROOT}.3`))[0].instanceCount, 4);

  const absolute = instances.find((i) => i.sopInstanceUID === `${ROOT}.3.1.99`)!;
  assertEquals(absolute.location, {
    kind: "absolute",
    path: "/elsewhere/on/disk/indexed-in-place.dcm",
  });
  // Outside the granted directory: null bytes rather than an attempt to escape it.
  assertEquals(await db.readInstance(`${ROOT}.3.1.99`), null);
  assertEquals(await db.readThumbnail(`${ROOT}.3.1.99`), null);

  const url = instances.find((i) => i.sopInstanceUID === `${ROOT}.3.1.98`)!;
  assertEquals(url.location, { kind: "url", url: "https://example.invalid/wado/instance" });
  assertEquals(await db.readInstance(`${ROOT}.3.1.98`), null);
});

Deno.test("ctk: thumbnails come from the database's own thumbs/ tree", async () => {
  const db = await open();
  const png = await db.readThumbnail(`${ROOT}.1.1.1`);
  assert(png, "a thumbnail was found");
  // Reusing ctk's thumbnails beats re-rendering ones the database already has.
  assertEquals(Array.from(png!.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assertEquals(await db.readThumbnail("1.2.3.not.here"), null);
});

Deno.test("ctk: cached tags are matched case-insensitively", async () => {
  const db = await open();
  // ctkDICOMDatabase upper-cases a tag before caching it, so a caller writing the usual lower-case
  // form must still hit.
  assertEquals(await db.cachedTag(`${ROOT}.1.1.1`, "0008,0060"), "CT");
  assertEquals(await db.cachedTag(`${ROOT}.1.1.1`, "0008,0060".toUpperCase()), "CT");
  assertEquals(await db.cachedTag(`${ROOT}.1.1.3`, "0020,0013"), "3");
  assertEquals(await db.cachedTag(`${ROOT}.3.1.1`, "0008,0060"), "MR");
  assertEquals(await db.cachedTag(`${ROOT}.1.1.1`, "0008,9999"), null);
  assertEquals(await db.cachedTag("1.2.3.not.here", "0008,0060"), null);
});

Deno.test("ctk: ColumnDisplayProperties drive presentation, Format parsed", async () => {
  const properties = await (await open()).columnDisplayProperties();
  assertEquals(properties.length, 14);
  const name = properties.find((p) =>
    p.tableName === "Patients" && p.fieldName === "DisplayedPatientsName"
  )!;
  assertEquals(name.displayedName, "Patient name");
  assertEquals(name.visible, true);
  assertEquals(name.weight, 1);
  assertEquals(name.format, { resizeMode: "stretch" });
  const count = properties.find((p) =>
    p.tableName === "Series" && p.fieldName === "DisplayedCount"
  )!;
  assertEquals(count.format, { resizeMode: "resizeToContents" });
  // Hidden columns are present, so a UI can offer them rather than lose them.
  assert(properties.some((p) => !p.visible), "the fixture has a hidden column");
});

Deno.test("ctk: the tag cache is optional", async () => {
  const bytes = await Deno.readFile(FIXTURES + CTK_DATABASE_FILE);
  const db = await openCtkDicomDatabase(
    memoryDatabaseDirectory({ [CTK_DATABASE_FILE]: bytes }, "no-cache"),
  );
  assertEquals(db.hasTagCache(), false);
  assertEquals(await db.cachedTag(`${ROOT}.1.1.1`, "0008,0060"), null);
  // Everything else still works: the cache is a cache.
  assertEquals((await db.patients()).length, 2);
});

Deno.test("ctk: opening the wrong directory says what went wrong", async () => {
  const missing = await refusal(() =>
    openCtkDicomDatabase(memoryDatabaseDirectory({}, "Downloads"))
  );
  assert(missing.includes("no ctkDICOM.sql in Downloads"), missing);
  // The message has to say what to pick instead, because picking the wrong folder is the single
  // most likely way a user meets this - and that it already looked below.
  assert(missing.includes("level(s) below it"), missing);
  assert(missing.includes("the directory above it"), missing);
  // A SQLite file that is not a ctk database: name the missing table rather than fail later on a
  // null row. stress.sql is a real database with none of the DICOM tables.
  const stress = await Deno.readFile(FIXTURES + "stress.sql");
  const wrong = await refusal(() =>
    openCtkDicomDatabase(memoryDatabaseDirectory({ [CTK_DATABASE_FILE]: stress }, "odd"))
  );
  assert(wrong.includes("not a ctkDICOMDatabase: it has no Patients table"), wrong);
});

Deno.test("ctk: locationOf classifies the three Images row shapes", () => {
  assertEquals(locationOf("dicom/a/b/c.dcm", null), { kind: "relative", path: "dicom/a/b/c.dcm" });
  assertEquals(locationOf("/abs/c.dcm", null), { kind: "absolute", path: "/abs/c.dcm" });
  // A Windows database holds drive-letter paths, equally outside a granted handle.
  assertEquals(locationOf("C:\\data\\c.dcm", null), { kind: "absolute", path: "C:\\data\\c.dcm" });
  assertEquals(locationOf(null, "https://x/y"), { kind: "url", url: "https://x/y" });
  assertEquals(locationOf(null, null), { kind: "none" });
  // A row with both prefers the local file.
  assertEquals(locationOf("dicom/c.dcm", "https://x/y"), {
    kind: "relative",
    path: "dicom/c.dcm",
  });
});

Deno.test("ctk: humanReadablePatientName matches ctk's displayed form", () => {
  // Only used when DisplayedPatientsName is empty, i.e. mid-import, but then a blank browser row
  // is worse than a derived one.
  assertEquals(humanReadablePatientName("PHANTOM^CT^^^"), "PHANTOM, CT");
  assertEquals(humanReadablePatientName("O'Brien^Máire^^Dr.^"), "O'Brien, Máire (Dr.)");
  assertEquals(humanReadablePatientName("Doe^John^Q^^Jr"), "Doe, John Q, Jr");
  assertEquals(humanReadablePatientName("Cher"), "Cher");
  assertEquals(humanReadablePatientName("^Given"), "Given");
  assertEquals(humanReadablePatientName(""), "");
});

Deno.test("ctk: the database is found when the directory ABOVE it was opened", async () => {
  // The common layout: the database directory sits beside the dicom tree it indexes, so granting
  // the parent is what makes both reachable at once.
  const files: Record<string, Uint8Array> = {};
  for (const name of [CTK_DATABASE_FILE, CTK_TAG_CACHE_FILE]) {
    files[`database/${name}`] = await Deno.readFile(FIXTURES + name);
  }
  const db = await openCtkDicomDatabase(memoryDatabaseDirectory(files, "SteveData"));
  assertEquals(db.subPath(), "database");
  assertEquals(db.describe(), "SteveData/database");
  assertEquals(db.schemaVersion(), "0.8.1");
  assertEquals((await db.patients()).length, 2);
  assertEquals(db.hasTagCache(), true, "the tag cache beside it is found too");
});

Deno.test("ctk: an absolutely-stored instance resolves into the granted tree", async () => {
  // What a real database looks like when files were indexed in place: Images.Filename is an
  // absolute path into a dicom tree BESIDE the database directory. Granting the parent is the
  // only thing that makes it reachable, and the tail of the stored path is what locates it.
  const encoder = new TextEncoder();
  const files: Record<string, Uint8Array> = {};
  for (const name of [CTK_DATABASE_FILE, CTK_TAG_CACHE_FILE]) {
    files[`database/${name}`] = await Deno.readFile(FIXTURES + name);
  }
  // The fixture's absolute row points at /elsewhere/on/disk/indexed-in-place.dcm; put a file where
  // its TAIL says, under the granted root - beside the database directory, as a real dicom tree is.
  files["on/disk/indexed-in-place.dcm"] = encoder.encode("indexed in place");

  const db = await openCtkDicomDatabase(memoryDatabaseDirectory(files, "SteveData"));
  const uid = `${ROOT}.3.1.99`;
  assertEquals(await db.pathOf(uid), "on/disk/indexed-in-place.dcm");
  assertEquals(
    new TextDecoder().decode((await db.readInstance(uid))!),
    "indexed in place",
    "the absolute path was followed into the granted tree",
  );
  // A URL-only row is still unreachable, and says so by being null rather than throwing.
  assertEquals(await db.readInstance(`${ROOT}.3.1.98`), null);
});

Deno.test("ctk: an absolute path with nothing matching stays unreachable", async () => {
  const db = await open();
  // The committed fixture has no file at the absolute row's tail, so the search finds nothing.
  assertEquals(await db.pathOf(`${ROOT}.3.1.99`), null);
  assertEquals(await db.readInstance(`${ROOT}.3.1.99`), null);
});

Deno.test("ctk: the real-world layout opens from the parent, absolute paths and all", async () => {
  // A database as it actually is in the field: ctkDICOM.sql in a `database` subdirectory beside
  // the dicom tree it indexes, with ABSOLUTE paths in Images.Filename because the files were
  // indexed in place. Granting the parent has to make the whole thing work; this is the case that
  // sent a real user's browse to "none of its 64 instances are reachable".
  const root = await Deno.makeTempDir({ prefix: "ctk-real-layout-" });
  const fixture = await makeLiveFixture(root, {
    size: 8,
    slices: 4,
    databaseSubdir: "database",
    absolutePaths: true,
  });
  assertEquals(fixture.databaseSubdir, "database");

  const db = await openCtkDicomDatabase(denoDatabaseDirectory(root));
  assertEquals(db.subPath(), "database", "found one level down");
  assertEquals((await db.patients()).length, 1);

  const series = fixture.series[0].series;
  const instances = await db.instances(series.seriesInstanceUID);
  assertEquals(instances.length, 4);
  // The rows really are absolute - this is not testing the easy case by accident.
  assertEquals([...new Set(instances.map((i) => i.location.kind))], ["absolute"]);

  // ... and every one of them is readable anyway, because its tail lands in the sibling tree.
  for (const instance of instances) {
    const bytes = await db.readInstance(instance.sopInstanceUID);
    assert(bytes, `${instance.sopInstanceUID} should be readable from the parent directory`);
    assertEquals(new TextDecoder().decode(bytes!.subarray(128, 132)), "DICM");
  }
  const path = await db.pathOf(instances[0].sopInstanceUID);
  assert(path && path.startsWith("dicom/"), `resolved inside the granted tree: ${path}`);

  await Deno.remove(root, { recursive: true });
});

Deno.test("ctk: opening the database directory itself still works for absolute paths", async () => {
  // The other half: the user grants the database directory, and the absolute paths point into a
  // dicom tree inside IT. The same tail search has to find them.
  const root = await Deno.makeTempDir({ prefix: "ctk-abs-" });
  const fixture = await makeLiveFixture(root, { size: 8, slices: 4, absolutePaths: true });
  const db = await openCtkDicomDatabase(denoDatabaseDirectory(root));
  assertEquals(db.subPath(), "");
  const instances = await db.instances(fixture.series[0].series.seriesInstanceUID);
  assertEquals([...new Set(instances.map((i) => i.location.kind))], ["absolute"]);
  assert(await db.readInstance(instances[0].sopInstanceUID), "readable from the database directory");
  await Deno.remove(root, { recursive: true });
});

Deno.test("ctk: a backend with no listing probes the conventional names", async () => {
  // HTTP cannot list a directory, so the one-level-down search has to guess - and the guesses are
  // the names people actually use. Without this, ?db=<url> could only ever open a database that
  // sits at the root of what is served.
  const files: Record<string, Uint8Array> = {};
  for (const name of [CTK_DATABASE_FILE, CTK_TAG_CACHE_FILE]) {
    files[`db/${name}`] = await Deno.readFile(FIXTURES + name);
  }
  const listless = readOnly(memoryDatabaseDirectory(files, "served"));
  assertEquals(typeof (listless as { list?: unknown }).list, "function", "memory can list");
  // Take the listing away, which is what an HTTP directory looks like.
  const { list: _dropped, ...noList } = listless as Record<string, unknown>;
  const db = await openCtkDicomDatabase(noList as unknown as Parameters<typeof openCtkDicomDatabase>[0]);
  assertEquals(db.subPath(), "db");
  assertEquals((await db.patients()).length, 2);
});
