// Reading a ctkDICOMDatabase: the patient / study / series / instance hierarchy Slicer's DICOM
// module browses, from the real database on disk.
//
// READ ONLY, deliberately (docs/MRCOM-PLAN.md §6.2). Slicer stays the only writer, so the
// `Displayed*` columns, the tag cache and ColumnDisplayProperties can never be left inconsistent by
// us. Saving a scene writes new DICOM FILES for Slicer to index; it does not edit this database.
//
// The row shapes carry the `Displayed*` columns, because that denormalization is the whole point of
// them: CTK's browser shows those columns rather than recomputing counts, and so should we. The
// field names mirror the Qt roles of Punzo's visual browser (ctkDICOMPatientModel etc.), which is
// the right field list for a card UI - see docs/MRCOM-PLAN.md §M5.

import { type DatabaseDirectory } from "./directory.ts";
import { SqliteReader, type SqlRow, type SqlValue } from "./sqlite.ts";

export const CTK_DATABASE_FILE = "ctkDICOM.sql";
export const CTK_TAG_CACHE_FILE = "ctkDICOMTagCache.sql";
/** The schema this adapter was written against. A different one is reported, not guessed at. */
export const SUPPORTED_SCHEMA_VERSIONS = ["0.8.1"];
/** How far below the granted directory to look for ctkDICOM.sql. */
const SEARCH_DEPTH = 2;
/**
 * Conventional names for the database directory, probed when the backend cannot list.
 *
 * An HTTP directory has no listing, so the search has to guess; these are the names ctk, Slicer
 * and the people who set them up actually use. A wrong guess costs one HEAD request.
 */
const DATABASE_DIRECTORY_NAMES = ["database", "db", "ctkDICOM", "DICOMDatabase", "dicomDatabase"];

const text = (value: SqlValue): string => (value === null || value === undefined ? "" : String(value));
const maybe = (value: SqlValue): string | null =>
  value === null || value === undefined || value === "" ? null : String(value);
const count = (value: SqlValue): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export interface PatientRow {
  /** The synthetic primary key. DICOM has no patient UID, so ctk autoincrements one. */
  patientUID: string;
  patientID: string;
  /** The raw PN value, carets and all. */
  patientName: string;
  /** `DisplayedPatientsName` - "Last, First Middle, Suffix (Prefix)", precomputed by ctk. */
  displayedName: string;
  patientBirthDate: string | null;
  patientSex: string | null;
  insertTimestamp: string | null;
  /** `DisplayedNumberOfStudies`, or null when ctk has not generated it yet. */
  studyCount: number | null;
  displayedLastStudyDate: string | null;
}

export interface StudyRow {
  studyInstanceUID: string;
  patientUID: string;
  studyID: string | null;
  studyDate: string | null;
  studyTime: string | null;
  studyDescription: string;
  accessionNumber: string | null;
  modalitiesInStudy: string[];
  institutionName: string | null;
  insertTimestamp: string | null;
  /** `DisplayedNumberOfSeries`. */
  seriesCount: number | null;
}

export interface SeriesRow {
  seriesInstanceUID: string;
  studyInstanceUID: string;
  seriesNumber: number | null;
  seriesDescription: string;
  modality: string;
  bodyPartExamined: string | null;
  frameOfReferenceUID: string | null;
  seriesDate: string | null;
  insertTimestamp: string | null;
  /** `DisplayedCount` - the instance count ctk precomputed. */
  instanceCount: number | null;
  /** `DisplayedSize`, e.g. "512x512". */
  displayedSize: string | null;
  displayedNumberOfFrames: number | null;
}

/** How an instance's bytes can be reached, which is not always "a file in this directory". */
export type InstanceLocation =
  /** A path relative to the database directory: the normal case. */
  | { kind: "relative"; path: string }
  /**
   * An absolute path. Real databases hold these when files were indexed in place rather than
   * copied, and they are OUTSIDE a granted directory handle - so a browser cannot reach them.
   */
  | { kind: "absolute"; path: string }
  /** Reachable only over the network. */
  | { kind: "url"; url: string }
  /** Neither a filename nor a URL: the row exists but points nowhere. */
  | { kind: "none" };

export interface InstanceRow {
  sopInstanceUID: string;
  seriesInstanceUID: string;
  insertTimestamp: string | null;
  location: InstanceLocation;
}

/** One row of ColumnDisplayProperties: how CTK's own browser presents a column. */
export interface ColumnDisplayProperty {
  tableName: string;
  fieldName: string;
  displayedName: string;
  visible: boolean;
  weight: number;
  /** Parsed `Format` JSON: `{ resizeMode?, sort? }`. */
  format: { resizeMode?: string; sort?: string };
}

/** The read surface. One interface, so a TypeScript-native backend can mirror it (§M4). */
export interface DicomDatabase {
  describe(): string;
  schemaVersion(): string;
  patients(): Promise<PatientRow[]>;
  studies(patientUID?: string): Promise<StudyRow[]>;
  series(studyInstanceUID?: string): Promise<SeriesRow[]>;
  instances(seriesInstanceUID: string): Promise<InstanceRow[]>;
  /** An instance's bytes, or null when it is not reachable from here. */
  readInstance(sopInstanceUID: string): Promise<Uint8Array | null>;
  /** The thumbnail ctk generated for an instance, if there is one. */
  readThumbnail(sopInstanceUID: string): Promise<Uint8Array | null>;
  /** A cached tag value, e.g. "0008,0060". Case-insensitive in the tag. */
  cachedTag(sopInstanceUID: string, tag: string): Promise<string | null>;
  columnDisplayProperties(): Promise<ColumnDisplayProperty[]>;
}

export interface OpenOptions {
  /** Load the tag cache too. Default true; it is a second file and may be absent. */
  tagCache?: boolean;
  /**
   * Look for the database below the directory given, not only in it. Default true.
   *
   * The common layout puts the database directory BESIDE the `dicom` tree it indexes, so granting
   * the parent is what makes both reachable at once - and it is the only thing that makes an
   * absolutely-stored `Images.Filename` resolvable, since those point into the sibling tree.
   */
  search?: boolean;
}

/** Where ctkDICOM.sql was found, relative to the directory the caller passed. */
async function findDatabase(
  directory: DatabaseDirectory,
  search: boolean,
): Promise<string | null> {
  if (await directory.exists(CTK_DATABASE_FILE)) return "";
  if (!search) return null;
  if (!directory.list) {
    // No listing (HTTP): probe the conventional names instead of giving up.
    for (const name of DATABASE_DIRECTORY_NAMES) {
      if (await directory.exists(`${name}/${CTK_DATABASE_FILE}`)) return name;
    }
    return null;
  }
  // Breadth first, so the shallowest database wins and a deep tree cannot cost much.
  let level = [""];
  for (let depth = 0; depth < SEARCH_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const base of level) {
      for (const entry of await directory.list(base)) {
        if (!entry.isDirectory) continue;
        const path = base ? `${base}/${entry.name}` : entry.name;
        if (await directory.exists(`${path}/${CTK_DATABASE_FILE}`)) return path;
        next.push(path);
      }
    }
    level = next;
  }
  return null;
}

/**
 * Open a ctkDICOMDatabase for reading.
 *
 * @param directory the database directory, e.g. the one a user granted
 * @param options see OpenOptions
 * @returns a read-only database
 */
export async function openCtkDicomDatabase(
  directory: DatabaseDirectory,
  options: OpenOptions = {},
): Promise<CtkDicomDatabase> {
  const base = await findDatabase(directory, options.search !== false);
  if (base === null) {
    throw new Error(
      `no ${CTK_DATABASE_FILE} in ${directory.describe()} or ${SEARCH_DEPTH} level(s) below it - ` +
        `pick the DICOM database directory, or the directory above it (Slicer shows the path ` +
        `under the DICOM module's "DICOM database settings")`,
    );
  }
  const prefix = base ? base + "/" : "";
  const file = await directory.openFile(prefix + CTK_DATABASE_FILE);
  if (!file) {
    throw new Error(`${directory.describe()}/${prefix}${CTK_DATABASE_FILE} could not be read`);
  }
  const reader = await SqliteReader.open(file);
  for (const table of ["Patients", "Studies", "Series", "Images"]) {
    if (!reader.has(table)) {
      throw new Error(
        `${directory.describe()}/${prefix}${CTK_DATABASE_FILE} is a SQLite database but not a ` +
          `ctkDICOMDatabase: it has no ${table} table`,
      );
    }
  }

  let version = "";
  if (reader.has("SchemaInfo")) {
    const rows = await reader.scan("SchemaInfo");
    version = text(rows[0]?.Version);
  }

  let tagCache: SqliteReader | null = null;
  if (options.tagCache !== false) {
    const cacheFile = await directory.openFile(prefix + CTK_TAG_CACHE_FILE);
    if (cacheFile) {
      try {
        const cacheReader = await SqliteReader.open(cacheFile);
        if (cacheReader.has("TagCache")) tagCache = cacheReader;
      } catch {
        // A tag cache that will not open is not fatal: it is a cache.
        tagCache = null;
      }
    }
  }

  return new CtkDicomDatabase(directory, reader, version, tagCache, prefix);
}

export class CtkDicomDatabase implements DicomDatabase {
  constructor(
    private readonly directory: DatabaseDirectory,
    private readonly reader: SqliteReader,
    private readonly version: string,
    private readonly tagCache: SqliteReader | null,
    /** Where the database sits inside the granted directory: "" or "sub/dir/". */
    private readonly prefix: string = "",
  ) {}

  private cache = new Map<string, SqlRow[]>();
  private tagRows: Map<string, string> | null = null;
  /**
   * How an absolutely-stored path maps into this directory, once one has been worked out: drop
   * `drop` leading segments of the stored path and join the rest onto `base`.
   */
  private absoluteMap: { drop: number; base: string } | null = null;

  /**
   * Turn an `Images.Filename` into a path inside the directory that was opened, or null.
   *
   * A relative filename is relative to the database directory, which is `prefix` here.
   *
   * An ABSOLUTE one is the interesting case, and a common one: ctkDICOMDatabase stores an absolute
   * path whenever files were indexed in place rather than copied, and a browser cannot follow it
   * out of the granted tree. But the usual layout puts the database directory beside the `dicom`
   * tree it indexes, so if the user granted the directory ABOVE the database, the tail of that
   * absolute path is reachable. So: try successively shorter tails until one exists, against the
   * granted root first and then against the database's own directory. The offset that worked is
   * remembered, because every instance of a database shares it - one search, then one probe each.
   */
  private async resolve(filename: string): Promise<string | null> {
    if (!filename) return null;
    const location = locationOf(filename, null);
    if (location.kind === "relative") return this.prefix + location.path;
    if (location.kind !== "absolute") return null;

    const segments = filename.replace(/\\/g, "/").split("/").filter((p) => p.length > 0);
    // A Windows drive letter is not a directory name anywhere.
    if (/^[A-Za-z]:$/.test(segments[0] ?? "")) segments.shift();
    const bases = this.prefix ? ["", this.prefix] : [""];

    if (this.absoluteMap) {
      const candidate = this.absoluteMap.base + segments.slice(this.absoluteMap.drop).join("/");
      if (await this.directory.exists(candidate)) return candidate;
      this.absoluteMap = null; // the layout is not what it was; work it out again
    }
    for (let drop = 0; drop < segments.length; drop++) {
      for (const base of bases) {
        const candidate = base + segments.slice(drop).join("/");
        if (await this.directory.exists(candidate)) {
          this.absoluteMap = { drop, base };
          return candidate;
        }
      }
    }
    return null;
  }

  describe(): string {
    const base = this.directory.describe().replace(/\/+$/, "");
    return this.prefix ? `${base}/${this.prefix.replace(/\/$/, "")}` : this.directory.describe();
  }

  /** Where the database sits inside the directory that was opened; "" when it is the directory. */
  subPath(): string {
    return this.prefix.replace(/\/$/, "");
  }

  schemaVersion(): string {
    return this.version;
  }

  /** Whether the schema is one this adapter was written against. */
  isSupportedSchema(): boolean {
    return SUPPORTED_SCHEMA_VERSIONS.includes(this.version);
  }

  /** Whether a tag cache was found. */
  hasTagCache(): boolean {
    return this.tagCache !== null;
  }

  private async table(name: string): Promise<SqlRow[]> {
    const cached = this.cache.get(name);
    if (cached) return cached;
    const rows = await this.reader.scan(name);
    this.cache.set(name, rows);
    return rows;
  }

  async patients(): Promise<PatientRow[]> {
    const rows = await this.table("Patients");
    return rows.map((row) => ({
      patientUID: text(row.UID),
      patientID: text(row.PatientID),
      patientName: text(row.PatientsName),
      // Fall back to the raw name when ctk has not generated the displayed one yet, so a freshly
      // imported database still shows something rather than a blank row.
      displayedName: text(row.DisplayedPatientsName) || humanReadablePatientName(text(row.PatientsName)),
      patientBirthDate: maybe(row.PatientsBirthDate),
      patientSex: maybe(row.PatientsSex),
      insertTimestamp: maybe(row.InsertTimestamp),
      studyCount: count(row.DisplayedNumberOfStudies),
      displayedLastStudyDate: maybe(row.DisplayedLastStudyDate),
    }));
  }

  async studies(patientUID?: string): Promise<StudyRow[]> {
    const rows = await this.table("Studies");
    return rows
      .filter((row) => patientUID === undefined || text(row.PatientsUID) === patientUID)
      .map((row) => ({
        studyInstanceUID: text(row.StudyInstanceUID),
        patientUID: text(row.PatientsUID),
        studyID: maybe(row.StudyID),
        studyDate: maybe(row.StudyDate),
        studyTime: maybe(row.StudyTime),
        studyDescription: text(row.StudyDescription),
        accessionNumber: maybe(row.AccessionNumber),
        // ctk stores these backslash-separated, as DICOM multiplicity
        modalitiesInStudy: text(row.ModalitiesInStudy).split("\\").filter((m) => m.length > 0),
        institutionName: maybe(row.InstitutionName),
        insertTimestamp: maybe(row.InsertTimestamp),
        seriesCount: count(row.DisplayedNumberOfSeries),
      }));
  }

  async series(studyInstanceUID?: string): Promise<SeriesRow[]> {
    const rows = await this.table("Series");
    return rows
      .filter((row) =>
        studyInstanceUID === undefined || text(row.StudyInstanceUID) === studyInstanceUID
      )
      .map((row) => ({
        seriesInstanceUID: text(row.SeriesInstanceUID),
        studyInstanceUID: text(row.StudyInstanceUID),
        seriesNumber: count(row.SeriesNumber),
        seriesDescription: text(row.SeriesDescription),
        modality: text(row.Modality),
        bodyPartExamined: maybe(row.BodyPartExamined),
        frameOfReferenceUID: maybe(row.FrameOfReferenceUID),
        seriesDate: maybe(row.SeriesDate),
        insertTimestamp: maybe(row.InsertTimestamp),
        instanceCount: count(row.DisplayedCount),
        displayedSize: maybe(row.DisplayedSize),
        displayedNumberOfFrames: count(row.DisplayedNumberOfFrames),
      }));
  }

  async instances(seriesInstanceUID: string): Promise<InstanceRow[]> {
    const rows = await this.table("Images");
    return rows
      .filter((row) => text(row.SeriesInstanceUID) === seriesInstanceUID)
      .map((row) => ({
        sopInstanceUID: text(row.SOPInstanceUID),
        seriesInstanceUID: text(row.SeriesInstanceUID),
        insertTimestamp: maybe(row.InsertTimestamp),
        location: locationOf(maybe(row.Filename), maybe(row.URL)),
      }));
  }

  /** Every instance, for callers that want to resolve a whole study at once. */
  async allInstances(): Promise<InstanceRow[]> {
    const rows = await this.table("Images");
    return rows.map((row) => ({
      sopInstanceUID: text(row.SOPInstanceUID),
      seriesInstanceUID: text(row.SeriesInstanceUID),
      insertTimestamp: maybe(row.InsertTimestamp),
      location: locationOf(maybe(row.Filename), maybe(row.URL)),
    }));
  }

  /** Where an instance's file is inside the opened directory, or null when it is out of reach. */
  async pathOf(sopInstanceUID: string): Promise<string | null> {
    const rows = await this.table("Images");
    const row = rows.find((r) => text(r.SOPInstanceUID) === sopInstanceUID);
    return row ? await this.resolve(text(row.Filename)) : null;
  }

  async readInstance(sopInstanceUID: string): Promise<Uint8Array | null> {
    const path = await this.pathOf(sopInstanceUID);
    // A URL-only row needs a fetch the caller should decide about rather than have done silently.
    return path ? await this.directory.readFile(path) : null;
  }

  async readThumbnail(sopInstanceUID: string): Promise<Uint8Array | null> {
    const path = await this.pathOf(sopInstanceUID);
    if (!path) return null;
    // ctk stores a thumbnail at the same sub-path under thumbs/, as a .png
    const thumb = path.replace(/(^|\/)dicom\//, "$1thumbs/").replace(/\.dcm$/i, ".png");
    return thumb === path ? null : await this.directory.readFile(thumb);
  }

  async cachedTag(sopInstanceUID: string, tag: string): Promise<string | null> {
    if (!this.tagCache) return null;
    if (!this.tagRows) {
      this.tagRows = new Map();
      for (const row of await this.tagCache.scan("TagCache")) {
        // ctkDICOMDatabase upper-cases a tag before caching it, so look up that way.
        this.tagRows.set(`${text(row.SOPInstanceUID)}|${text(row.Tag).toUpperCase()}`, text(row.Value));
      }
    }
    const found = this.tagRows.get(`${sopInstanceUID}|${tag.toUpperCase()}`);
    return found === undefined ? null : found;
  }

  async columnDisplayProperties(): Promise<ColumnDisplayProperty[]> {
    if (!this.reader.has("ColumnDisplayProperties")) return [];
    const rows = await this.table("ColumnDisplayProperties");
    return rows.map((row) => {
      let format: { resizeMode?: string; sort?: string } = {};
      const raw = text(row.Format);
      if (raw) {
        try {
          format = JSON.parse(raw);
        } catch {
          // A malformed Format is cosmetic; the column is still usable.
          format = {};
        }
      }
      return {
        tableName: text(row.TableName),
        fieldName: text(row.FieldName),
        displayedName: text(row.DisplayedName),
        visible: Number(row.Visibility ?? 0) !== 0,
        weight: Number(row.Weight ?? 0),
        format,
      };
    });
  }
}

/** Classify an Images row's Filename/URL pair. */
export function locationOf(filename: string | null, url: string | null): InstanceLocation {
  if (filename) {
    return filename.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filename)
      ? { kind: "absolute", path: filename }
      : { kind: "relative", path: filename };
  }
  if (url) return { kind: "url", url };
  return { kind: "none" };
}

/**
 * "Last, First Middle, Suffix (Prefix)" from a PN value, the way
 * ctkDICOMDisplayedFieldGeneratorDefaultRule does.
 *
 * Only used when `DisplayedPatientsName` is empty - ctk fills it in during import, but a database
 * mid-import has rows without it, and a blank name in a browser is worse than a derived one.
 */
export function humanReadablePatientName(pn: string): string {
  if (!pn) return "";
  const [family = "", given = "", middle = "", prefix = "", suffix = ""] = pn.split("^");
  let name = family;
  const rest = [given, middle].filter((p) => p.length > 0).join(" ");
  if (rest) name = name ? `${name}, ${rest}` : rest;
  if (suffix) name = name ? `${name}, ${suffix}` : suffix;
  if (prefix) name = name ? `${name} (${prefix})` : prefix;
  return name;
}
