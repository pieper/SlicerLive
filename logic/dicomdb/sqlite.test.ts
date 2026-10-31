// T1: the read-only SQLite reader, against files written by real SQLite.
//
// The fixtures come from logic/dicomdb/fixtures/make-fixture.py, i.e. from SQLite itself - a reader
// tested against bytes it also produced proves nothing. db/ctkDICOM.sql uses CTK's real schema
// (0.8.1) with synthetic rows; db/stress.sql covers the file-format edges a realistic database may
// not happen to contain, each of which silently corrupts data when read wrongly.
import { assert, assertEquals } from "../../mrson/assert.ts";
import { bytesAsSqliteFile, parseColumns, readVarint, rowidAlias, SqliteReader } from "./sqlite.ts";

const FIXTURES = new URL("./fixtures/db/", import.meta.url).pathname;

async function open(name: string): Promise<SqliteReader> {
  return await SqliteReader.open(
    bytesAsSqliteFile(await Deno.readFile(FIXTURES + name)),
  );
}

/** A SqliteFile that counts reads, to show the page cache is doing something. */
function countingFile(bytes: Uint8Array) {
  let reads = 0;
  return {
    reads: () => reads,
    file: {
      read(offset: number, length: number) {
        reads++;
        return Promise.resolve(bytes.subarray(offset, offset + length));
      },
      size: () => Promise.resolve(bytes.byteLength),
    },
  };
}

// --- the realistic database -------------------------------------------------------------------

Deno.test("reads CTK's schema: the tables and their columns in order", async () => {
  const db = await open("ctkDICOM.sql");
  assertEquals(db.pageSize, 4096);
  for (const table of ["SchemaInfo", "Patients", "Studies", "Series", "Images"]) {
    assert(db.has(table), `${table} should be present`);
  }
  assert(!db.has("NoSuchTable"), "a table that is not there must not be reported present");

  // column ORDER matters: values are positional in the record, so an off-by-one would scramble
  assertEquals(db.columns("Images"), [
    "SOPInstanceUID",
    "Filename",
    "URL",
    "SeriesInstanceUID",
    "InsertTimestamp",
    "DisplayedFieldsUpdatedTimestamp",
  ]);
  assertEquals(db.columns("Series").slice(0, 7), [
    "SeriesInstanceUID",
    "StudyInstanceUID",
    "SeriesNumber",
    "SeriesDate",
    "SeriesTime",
    "SeriesDescription",
    "Modality",
  ]);
});

Deno.test("the schema version is the one the adapter expects", async () => {
  const db = await open("ctkDICOM.sql");
  assertEquals((await db.scan("SchemaInfo"))[0].Version, "0.8.1");
});

Deno.test("Patients.UID comes back populated - it aliases the rowid", async () => {
  // `UID INTEGER PRIMARY KEY AUTOINCREMENT` is stored as NULL in every record and has to be taken
  // from the rowid instead. Miss that and every patient's key is null, which breaks the join to
  // Studies.PatientsUID and is not obvious from a glance at the data.
  const db = await open("ctkDICOM.sql");
  const patients = await db.scan("Patients");
  assertEquals(patients.length, 2);
  assertEquals(patients.map((p) => p.UID), [1, 2]);
  assertEquals(rowidAlias(db.sqlOf("Patients"), db.columns("Patients")), "UID");
});

Deno.test("text comes back as text, including non-ASCII", async () => {
  const db = await open("ctkDICOM.sql");
  const patients = await db.scan("Patients");
  assertEquals(patients[0].DisplayedPatientsName, "Phantom, CT");
  // a caret, an apostrophe, a comma and an accented character - all ordinary in PN values
  assertEquals(patients[0].PatientsName, "PHANTOM^CT^^^");
  assertEquals(patients[1].DisplayedPatientsName, "O'Brien, Máire (Dr.)");
});

Deno.test("NULL is null, not an empty string or a zero", async () => {
  const db = await open("ctkDICOM.sql");
  const patients = await db.scan("Patients");
  assertEquals(patients[1].PatientsBirthDate, null);
  assertEquals(patients[0].Connections, null);
  // distinguishing null from "" matters: a reader that conflates them cannot tell "no birth date"
  // from "a birth date we failed to read"
  assert(patients[1].PatientsBirthDate !== "", "a NULL birth date must not decode as an empty string");
});

Deno.test("integers are numbers, and the Displayed* counts survive", async () => {
  const db = await open("ctkDICOM.sql");
  const patients = await db.scan("Patients");
  assertEquals(patients[0].DisplayedNumberOfStudies, 2);
  assertEquals(patients[1].DisplayedNumberOfStudies, 1);
  const series = await db.scan("Series");
  assertEquals(series.map((s) => s.DisplayedCount), [5, 1, 3, 4]);
  assertEquals(series.map((s) => s.SeriesNumber), [1, 2, 1, 1]);
});

Deno.test("the hierarchy joins up", async () => {
  const db = await open("ctkDICOM.sql");
  const [patients, studies, series, images] = await Promise.all([
    db.scan("Patients"),
    db.scan("Studies"),
    db.scan("Series"),
    db.scan("Images"),
  ]);
  assertEquals(studies.length, 3);
  assertEquals(series.length, 4);
  assertEquals(images.length, 15);

  // every study points at a real patient, every series at a real study
  const patientKeys = new Set(patients.map((p) => p.UID));
  for (const study of studies) assert(patientKeys.has(study.PatientsUID), String(study.PatientsUID));
  const studyKeys = new Set(studies.map((s) => s.StudyInstanceUID));
  for (const one of series) assert(studyKeys.has(one.StudyInstanceUID), String(one.StudyInstanceUID));

  // and the counts the Displayed* columns claim match the rows actually present
  for (const study of studies) {
    const own = series.filter((s) => s.StudyInstanceUID === study.StudyInstanceUID);
    assertEquals(own.length, study.DisplayedNumberOfSeries, String(study.StudyInstanceUID));
  }
});

Deno.test("the awkward Images rows are readable rather than fatal", async () => {
  const db = await open("ctkDICOM.sql");
  const images = await db.scan("Images");

  // a relative path, the normal case under UseShortStoragePath
  const relative = images.find((i) => typeof i.Filename === "string" && !String(i.Filename).startsWith("/"));
  assert(relative, "expected a relative Filename");
  assert(
    /^dicom\/[0-9a-f]{8}\/[0-9a-f]{8}\/[0-9a-f]{32}\.dcm$/.test(String(relative!.Filename)),
    `hashed storage path: ${relative!.Filename}`,
  );

  // an ABSOLUTE path: a file indexed in place, which a single granted handle cannot reach
  const absolute = images.find((i) => String(i.Filename ?? "").startsWith("/"));
  assert(absolute, "expected an absolute Filename");
  assertEquals(absolute!.URL, null);

  // and one with no Filename at all, reachable only by URL
  const remote = images.find((i) => i.URL !== null);
  assert(remote, "expected a URL row");
  assertEquals(remote!.Filename, null);
});

Deno.test("ColumnDisplayProperties keeps its Format JSON intact", async () => {
  const db = await open("ctkDICOM.sql");
  const rows = await db.scan("ColumnDisplayProperties");
  const found = rows.find((r) => r.TableName === "Series" && r.FieldName === "SeriesNumber");
  assert(found, "the every-serial-type row should be there");
  assertEquals(found!.DisplayedName, "Series #");
  assertEquals(found!.Visibility, 1);
  // the Format column is JSON-in-a-string and drives resize/sort behaviour, so it has to survive
  const format = JSON.parse(String(found!.Format));
  assertEquals(format.resizeMode, "resizeToContents");
  assertEquals(format.sort, "ascending");
});

Deno.test("the tag cache is a separate database, with upper-cased tags", async () => {
  const db = await open("ctkDICOMTagCache.sql");
  const rows = await db.scan("TagCache");
  assert(rows.length > 0, "the tag cache should have rows");
  // ctkDICOMDatabase upper-cases a tag before caching it; a lower-case lookup would miss
  for (const row of rows) assertEquals(String(row.Tag), String(row.Tag).toUpperCase());
  assert(
    rows.some((r) => r.Tag === "0008,0060" && r.Value === "CT"),
    "the modality of a CT instance should be cached",
  );
});

// --- the format edges -------------------------------------------------------------------------

Deno.test("records larger than a page are reassembled from overflow pages", async () => {
  // 40 KB of text in a 4 KB page: without following the overflow chain this silently truncates.
  const db = await open("stress.sql");
  const rows = await db.scan("wide");
  assertEquals(rows.length, 4);
  for (let i = 0; i < rows.length; i++) {
    const payload = String(rows[i].payload);
    assertEquals(payload.length, `overflow-${String(i).padStart(4, "0")}-`.length * 3000);
    assertEquals(payload.slice(0, 14), `overflow-${String(i).padStart(4, "0")}-`);
    // the END of the value is what truncation would lose
    assert(payload.endsWith(`overflow-${String(i).padStart(4, "0")}-`), "tail of the overflow lost");
    const data = rows[i].data as Uint8Array;
    assertEquals(data.byteLength, 9000);
    assertEquals(data[0], i);
    assertEquals(data[8999], i);
  }
});

Deno.test("a multi-level b-tree is walked through its interior pages", async () => {
  // 600 rows cannot fit one leaf at a 4 KB page, so this only passes if interior pages are descended.
  const db = await open("stress.sql");
  const rows = await db.scan("many");
  assertEquals(rows.length, 600);
  // in rowid order, with none missing or duplicated
  assertEquals(rows[0].n, 0);
  assertEquals(rows[599].n, 599);
  const seen = new Set(rows.map((r) => Number(r.n)));
  assertEquals(seen.size, 600);
  for (let i = 0; i < 600; i++) assertEquals(rows[i].s, `s${String(i).padStart(5, "0")}`);
});

Deno.test("the stress fixture really does have interior b-tree pages", async () => {
  // The interior-page test above would still pass if `many` happened to fit in a single leaf - it
  // would just not be testing anything. Assert the fixture's shape directly, so shrinking it later
  // cannot quietly turn that test into a no-op.
  const bytes = await Deno.readFile(FIXTURES + "stress.sql");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pageSize = view.getUint16(16);

  const db = await open("stress.sql");
  const INTERIOR_TABLE = 0x05;
  for (const table of ["wide", "many"]) {
    const root = db.rootPageOf(table);
    const offset = (root - 1) * pageSize + (root === 1 ? 100 : 0);
    assertEquals(
      view.getUint8(offset),
      INTERIOR_TABLE,
      `${table}'s root should be an interior page, or the b-tree descent is untested`,
    );
  }
});

Deno.test("every serial type decodes to the right JavaScript value", async () => {
  const db = await open("stress.sql");
  const row = (await db.scan("types"))[0];

  assertEquals(row.nul, null);
  assertEquals(row.i1, 7);
  assertEquals(row.i2, 300);
  assertEquals(row.i3, 100000);
  assertEquals(row.i4, 1000000000);
  assertEquals(row.i6, 100000000000);
  assertEquals(row.i8, 4000000000000000000n); // past 2^53, so it stays a bigint
  assertEquals(row.f, -2.5);
  // serial types 8 and 9 encode the constants 0 and 1 with no bytes in the body at all
  assertEquals(row.zero, 0);
  assertEquals(row.one, 1);
  assertEquals(row.blob, new Uint8Array([0x00, 0x01, 0xfe, 0xff]));
  assertEquals(row.text, "café 中文");
  assertEquals(row.negative, -12345);
  assertEquals(row.big, 9007199254740993n);
});

Deno.test("an integer too large for a JS number stays a bigint rather than losing precision", async () => {
  const db = await open("stress.sql");
  const row = (await db.scan("types"))[0];
  // 2^53 + 1 is the smallest integer a double cannot represent.
  assertEquals(typeof row.big, "bigint");
  assertEquals(String(row.big), "9007199254740993");
  // Converting it to a number loses the last digit. This cannot be written as a comparison against
  // the literal 9007199254740993, because the SOURCE literal is itself rounded to ...992 - which is
  // the whole reason the value has to stay a bigint.
  assertEquals(Number(row.big).toString(), "9007199254740992");
});

// --- plumbing ---------------------------------------------------------------------------------

Deno.test("pages are cached, so a scan does not re-read them", async () => {
  const bytes = await Deno.readFile(FIXTURES + "stress.sql");
  const counting = countingFile(bytes);
  const db = await SqliteReader.open(counting.file);
  await db.scan("many");
  const first = counting.reads();
  await db.scan("many");
  assertEquals(counting.reads(), first, "a second scan should be served from the page cache");
});

Deno.test("a non-SQLite file is refused with a clear message", async () => {
  let message = "";
  try {
    await SqliteReader.open(bytesAsSqliteFile(new TextEncoder().encode("this is not a database".padEnd(200, " "))));
  } catch (error) {
    message = String((error as Error).message);
  }
  assert(message.includes("not a SQLite database"), message);

  let shortMessage = "";
  try {
    await SqliteReader.open(bytesAsSqliteFile(new Uint8Array(10)));
  } catch (error) {
    shortMessage = String((error as Error).message);
  }
  assert(shortMessage.includes("shorter than its header"), shortMessage);
});

Deno.test("asking for a table that is not there says what is", async () => {
  const db = await open("ctkDICOM.sql");
  let message = "";
  try {
    await db.scan("Nope");
  } catch (error) {
    message = String((error as Error).message);
  }
  assert(message.includes("no table"), message);
  assert(message.includes("images"), "the message should list what the database does have");
});

Deno.test("sqlite_master can be selected from, as it can in real SQLite", async () => {
  const db = await open("ctkDICOM.sql");
  assert(db.has("sqlite_master"), "sqlite_master must be queryable although it is not a row in itself");
  const rows = await db.scan("sqlite_master");
  const tables = rows.filter((r) => r.type === "table").map((r) => String(r.name));
  assert(tables.includes("Images"), tables.join(","));
  // and the rootpage it reports agrees with rootPageOf()
  const images = rows.find((r) => r.name === "Images")!;
  assertEquals(Number(images.rootpage), db.rootPageOf("Images"));
});

Deno.test("varints decode at every width", () => {
  assertEquals(readVarint(new Uint8Array([0x00]), 0), [0n, 1]);
  assertEquals(readVarint(new Uint8Array([0x7f]), 0), [127n, 1]);
  assertEquals(readVarint(new Uint8Array([0x81, 0x00]), 0), [128n, 2]);
  assertEquals(readVarint(new Uint8Array([0x82, 0x01]), 0), [257n, 2]);
  // the ninth byte contributes all eight of its bits, not seven
  const nine = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  assertEquals(readVarint(nine, 0), [0xffffffffffffffffn, 9]);
  // and it reads from an offset, not just the start
  assertEquals(readVarint(new Uint8Array([0xaa, 0x7f]), 1), [127n, 2]);
});

Deno.test("column parsing handles quoting, constraints and nested parentheses", () => {
  assertEquals(
    parseColumns(`CREATE TABLE 'Images' ( 'SOPInstanceUID' VARCHAR(64) NOT NULL, 'Filename' VARCHAR(1024) NULL, PRIMARY KEY ('SOPInstanceUID') )`),
    ["SOPInstanceUID", "Filename"],
  );
  // VARCHAR(64) has a comma-free paren, but DECIMAL(10,2) does not - splitting naively breaks here
  assertEquals(
    parseColumns(`CREATE TABLE t (a DECIMAL(10,2), b TEXT, UNIQUE (a, b), CHECK (a > 0))`),
    ["a", "b"],
  );
  assertEquals(parseColumns(`CREATE TABLE t ("odd name" TEXT, [bracketed] INT, \`backtick\` INT)`), [
    "odd name",
    "bracketed",
    "backtick",
  ]);
  assertEquals(parseColumns("not a create table"), []);
});

Deno.test("rowidAlias only matches an actual INTEGER PRIMARY KEY", () => {
  assertEquals(rowidAlias("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)", ["id", "a"]), "id");
  assertEquals(rowidAlias("CREATE TABLE t ('UID' INTEGER PRIMARY KEY AUTOINCREMENT, a)", ["UID", "a"]), "UID");
  // a TEXT primary key is NOT a rowid alias, so its value really is in the record
  assertEquals(rowidAlias("CREATE TABLE t (id TEXT PRIMARY KEY, a)", ["id", "a"]), null);
  // nor is a composite key
  assertEquals(rowidAlias("CREATE TABLE t (a INT, b INT, PRIMARY KEY (a, b))", ["a", "b"]), null);
});
