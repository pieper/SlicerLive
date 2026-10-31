// A read-only SQLite reader, enough to read a ctkDICOMDatabase.
//
// WHY NOT sql.js / sqlite-wasm: this has to work in the browser over a File System Access handle, in
// Deno, and in CI, with no network and nothing to vendor. A WASM build is ~1.5 MB of binary that has
// to be fetched or committed, and it wants a VFS to reach an FSA file. What a ctkDICOMDatabase
// actually needs is full scans of eight small tables, which is a few hundred lines of file-format
// reading - so that is what this is.
//
// SCOPE, deliberately narrow: table b-trees, full scans, no indexes, no WAL, no writes, no SQL. A
// caller scans a table and filters in TypeScript. Index b-trees are not read at all, because a scan
// of a few thousand rows costs less than the code to walk an index would.
//
// Format reference: https://www.sqlite.org/fileformat2.html - section numbers in comments below.
//
// DOM-free, so it runs in Deno and the browser both.

/** Random access to the database file. The browser, Deno and a test all provide this differently. */
export interface SqliteFile {
  /** Exactly `length` bytes at `offset`. Must return fewer only at end of file. */
  read(offset: number, length: number): Promise<Uint8Array>;
  size(): Promise<number>;
}

export type SqlValue = string | number | bigint | Uint8Array | null;
export type SqlRow = Record<string, SqlValue>;

/** A Uint8Array as a SqliteFile. For tests, and for a database small enough to hold in memory. */
export function bytesAsSqliteFile(bytes: Uint8Array): SqliteFile {
  return {
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
    size: () => Promise.resolve(bytes.byteLength),
  };
}

const SQLITE_MAGIC = "SQLite format 3\0";

// b-tree page types (2.3)
const INTERIOR_TABLE = 0x05;
const LEAF_TABLE = 0x0d;

interface TableInfo {
  name: string;
  rootPage: number;
  columns: string[];
  /** The column that aliases the rowid, if any - see rowidAlias(). */
  rowidAliasColumn: string | null;
  sql: string;
}

export class SqliteReader {
  private constructor(
    private readonly file: SqliteFile,
    readonly pageSize: number,
    private readonly usableSize: number,
    private readonly encoding: "utf-8" | "utf-16le" | "utf-16be",
    private readonly tableByName: Map<string, TableInfo>,
  ) {}

  /** Page cache. A ctkDICOM.sql is a few MB and scanned once, so a plain map is enough. */
  private readonly pages = new Map<number, Uint8Array>();

  /**
   * Open a database and read its schema.
   *
   * @param file random access to the file
   * @returns a reader
   */
  static async open(file: SqliteFile): Promise<SqliteReader> {
    const header = await file.read(0, 100);
    if (header.byteLength < 100) throw new Error("not a SQLite database: shorter than its header");
    const magic = new TextDecoder("latin1").decode(header.subarray(0, 16));
    if (magic !== SQLITE_MAGIC) {
      throw new Error(`not a SQLite database: bad magic ${JSON.stringify(magic.slice(0, 15))}`);
    }
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    // 1.3: page size at 16, where 1 means 65536
    const raw = view.getUint16(16);
    const pageSize = raw === 1 ? 65536 : raw;
    if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) {
      throw new Error(`unsupported SQLite page size ${pageSize}`);
    }
    const reservedPerPage = view.getUint8(20);
    const encodingCode = view.getUint32(56);
    const encoding = encodingCode === 2
      ? "utf-16le"
      : encodingCode === 3
      ? "utf-16be"
      : "utf-8";

    const reader = new SqliteReader(
      file,
      pageSize,
      pageSize - reservedPerPage,
      encoding,
      new Map(),
    );
    await reader.readSchema();
    return reader;
  }

  /** Table names, in the order the schema declares them. */
  tables(): string[] {
    return [...this.tableByName.keys()];
  }

  /** Column names of a table, in declaration order. */
  columns(table: string): string[] {
    return this.table(table).columns.slice();
  }

  /** The CREATE TABLE statement, for diagnostics. */
  sqlOf(table: string): string {
    return this.table(table).sql;
  }

  /** The table's b-tree root page. For diagnostics, and for tests that assert a file's shape. */
  rootPageOf(table: string): number {
    return this.table(table).rootPage;
  }

  /**
   * Every row of a table.
   *
   * A full scan: there is no query planner here, so a caller filters in TypeScript. For a
   * ctkDICOMDatabase that is the right trade - the tables are small and read once.
   *
   * @param table table name, case-insensitively
   * @returns the rows, in b-tree (rowid) order
   */
  async scan(table: string): Promise<SqlRow[]> {
    const info = this.table(table);
    const rows: SqlRow[] = [];
    await this.walkTableBTree(info.rootPage, (rowid, payload) => {
      const values = this.decodeRecord(payload);
      const row: SqlRow = {};
      for (let i = 0; i < info.columns.length; i++) {
        const name = info.columns[i];
        let value = i < values.length ? values[i] : null;
        // 2.6.1: an INTEGER PRIMARY KEY column aliases the rowid and is stored as NULL.
        if (value === null && name === info.rowidAliasColumn) value = rowid;
        row[name] = value;
      }
      rows.push(row);
    });
    return rows;
  }

  /** Whether a table exists, case-insensitively. */
  has(table: string): boolean {
    return this.tableByName.has(table.toLowerCase());
  }

  private table(name: string): TableInfo {
    const info = this.tableByName.get(name.toLowerCase());
    if (!info) {
      throw new Error(
        `no table ${JSON.stringify(name)} in this database; it has: ${this.tables().join(", ")}`,
      );
    }
    return info;
  }

  // --- schema ---------------------------------------------------------------------------------

  /** sqlite_master is itself a table b-tree, rooted at page 1 (2.6). */
  private async readSchema(): Promise<void> {
    const MASTER_COLUMNS = ["type", "name", "tbl_name", "rootpage", "sql"];
    // sqlite_master does not appear as a row in itself, but real SQLite still lets you select from
    // it, so register it explicitly rather than leaving a hole a caller would trip over.
    this.tableByName.set("sqlite_master", {
      name: "sqlite_master",
      rootPage: 1,
      columns: MASTER_COLUMNS,
      rowidAliasColumn: null,
      sql: "CREATE TABLE sqlite_master (type, name, tbl_name, rootpage, sql)",
    });
    await this.walkTableBTree(1, (rowid, payload) => {
      const values = this.decodeRecord(payload);
      const row: SqlRow = {};
      MASTER_COLUMNS.forEach((name, i) => (row[name] = i < values.length ? values[i] : null));
      if (row.type !== "table") return Promise.resolve();
      const name = String(row.name ?? "");
      const sql = typeof row.sql === "string" ? row.sql : "";
      const rootPage = Number(row.rootpage ?? 0);
      // sqlite_sequence and other internal tables have no useful schema for us, but keep them
      // rather than filtering: a caller asking for one should get a real answer.
      const columns = parseColumns(sql);
      this.tableByName.set(name.toLowerCase(), {
        name,
        rootPage,
        columns,
        rowidAliasColumn: rowidAlias(sql, columns),
        sql,
      });
      void rowid;
      return Promise.resolve();
    });
  }

  // --- b-tree ---------------------------------------------------------------------------------

  private async page(number: number): Promise<Uint8Array> {
    const cached = this.pages.get(number);
    if (cached) return cached;
    const bytes = await this.file.read((number - 1) * this.pageSize, this.pageSize);
    this.pages.set(number, bytes);
    return bytes;
  }

  /** Walk a table b-tree depth first, calling `onCell` for every leaf cell. */
  private async walkTableBTree(
    rootPage: number,
    onCell: (rowid: number, payload: Uint8Array) => Promise<void> | void,
  ): Promise<void> {
    if (!Number.isInteger(rootPage) || rootPage < 1) return;
    const bytes = await this.page(rootPage);
    // Page 1 carries the 100 byte file header before its b-tree header (1.3).
    const base = rootPage === 1 ? 100 : 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = view.getUint8(base);
    const cellCount = view.getUint16(base + 3);
    const headerSize = type === INTERIOR_TABLE ? 12 : 8;
    const pointerArray = base + headerSize;

    if (type === INTERIOR_TABLE) {
      const children: number[] = [];
      for (let i = 0; i < cellCount; i++) {
        const cellOffset = view.getUint16(pointerArray + i * 2);
        children.push(view.getUint32(cellOffset)); // left child pointer
      }
      children.push(view.getUint32(base + 8)); // right-most pointer
      for (const child of children) await this.walkTableBTree(child, onCell);
      return;
    }
    if (type !== LEAF_TABLE) {
      // An index b-tree: not read, by design. Reaching one means a caller passed an index root.
      throw new Error(`expected a table b-tree page, got page type ${type}`);
    }

    for (let i = 0; i < cellCount; i++) {
      const cellOffset = view.getUint16(pointerArray + i * 2);
      let at = cellOffset;
      const [payloadSize, afterSize] = readVarint(bytes, at);
      at = afterSize;
      const [rowid, afterRowid] = readVarint(bytes, at);
      at = afterRowid;
      const payload = await this.readPayload(bytes, at, Number(payloadSize));
      await onCell(Number(rowid), payload);
    }
  }

  /**
   * A cell's payload, following overflow pages when it does not fit (1.6).
   *
   * The local-size arithmetic is the fiddly part of the format and silently truncates records if
   * it is wrong, so it follows the spec's formulas literally.
   */
  private async readPayload(
    pageBytes: Uint8Array,
    at: number,
    payloadSize: number,
  ): Promise<Uint8Array> {
    const usable = this.usableSize;
    const maxLocal = usable - 35;
    if (payloadSize <= maxLocal) {
      return pageBytes.subarray(at, at + payloadSize);
    }
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    let localSize = minLocal + ((payloadSize - minLocal) % (usable - 4));
    if (localSize > maxLocal) localSize = minLocal;

    const out = new Uint8Array(payloadSize);
    out.set(pageBytes.subarray(at, at + localSize), 0);
    let written = localSize;
    const view = new DataView(pageBytes.buffer, pageBytes.byteOffset, pageBytes.byteLength);
    let next = view.getUint32(at + localSize);

    while (next !== 0 && written < payloadSize) {
      const overflow = await this.page(next);
      const overflowView = new DataView(
        overflow.buffer,
        overflow.byteOffset,
        overflow.byteLength,
      );
      const take = Math.min(usable - 4, payloadSize - written);
      out.set(overflow.subarray(4, 4 + take), written);
      written += take;
      next = overflowView.getUint32(0);
    }
    if (written < payloadSize) {
      throw new Error(
        `truncated overflow chain: expected ${payloadSize} bytes, assembled ${written}`,
      );
    }
    return out;
  }

  // --- records --------------------------------------------------------------------------------

  /** Decode one record into its column values (2.1). */
  private decodeRecord(payload: Uint8Array): SqlValue[] {
    const [headerSize, afterHeaderSize] = readVarint(payload, 0);
    const serialTypes: bigint[] = [];
    let at = afterHeaderSize;
    const headerEnd = Number(headerSize);
    while (at < headerEnd) {
      const [value, next] = readVarint(payload, at);
      serialTypes.push(value);
      at = next;
    }

    const values: SqlValue[] = [];
    let body = headerEnd;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    for (const serial of serialTypes) {
      const type = Number(serial);
      if (type === 0) {
        values.push(null);
      } else if (type >= 1 && type <= 6) {
        const width = [0, 1, 2, 3, 4, 6, 8][type];
        values.push(readTwosComplement(view, body, width));
        body += width;
      } else if (type === 7) {
        values.push(view.getFloat64(body));
        body += 8;
      } else if (type === 8) {
        values.push(0);
      } else if (type === 9) {
        values.push(1);
      } else if (type >= 12 && type % 2 === 0) {
        const length = (type - 12) / 2;
        values.push(payload.slice(body, body + length));
        body += length;
      } else if (type >= 13 && type % 2 === 1) {
        const length = (type - 13) / 2;
        values.push(this.decodeText(payload.subarray(body, body + length)));
        body += length;
      } else {
        // 10 and 11 are reserved for internal use and should never appear in a file.
        throw new Error(`reserved SQLite serial type ${type}`);
      }
    }
    return values;
  }

  private decodeText(bytes: Uint8Array): string {
    return new TextDecoder(this.encoding).decode(bytes);
  }
}

// --- helpers ----------------------------------------------------------------------------------

/** A big-endian base-128 varint, up to 9 bytes (the 9th contributes all 8 bits). */
export function readVarint(bytes: Uint8Array, at: number): [bigint, number] {
  let result = 0n;
  for (let i = 0; i < 8; i++) {
    const byte = bytes[at + i];
    if (byte === undefined) throw new Error(`varint runs past the end of the page at ${at}`);
    result = (result << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) return [result, at + i + 1];
  }
  const ninth = bytes[at + 8];
  if (ninth === undefined) throw new Error(`varint runs past the end of the page at ${at}`);
  return [(result << 8n) | BigInt(ninth), at + 9];
}

/** A big-endian signed integer of `width` bytes. Returns a number when it fits exactly. */
function readTwosComplement(view: DataView, at: number, width: number): number | bigint {
  if (width === 1) return view.getInt8(at);
  if (width === 2) return view.getInt16(at);
  if (width === 4) return view.getInt32(at);
  let value = 0n;
  for (let i = 0; i < width; i++) value = (value << 8n) | BigInt(view.getUint8(at + i));
  const bits = BigInt(width * 8);
  if (value >= 1n << (bits - 1n)) value -= 1n << bits;
  // Keep it a number when that is lossless, so callers are not forced to handle bigint everywhere.
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;
}

const CONSTRAINT_START =
  /^(primary\s+key|unique|check|foreign\s+key|constraint)\b/i;

/**
 * Column names from a CREATE TABLE statement.
 *
 * Deliberately a small parser rather than a real one: ctkDICOMDatabase's schema is fixed and
 * simple. It takes the parenthesised column list, splits on commas at depth zero, and reads the
 * first token of each part, skipping table constraints.
 */
export function parseColumns(sql: string): string[] {
  const open = sql.indexOf("(");
  const close = sql.lastIndexOf(")");
  if (open < 0 || close < open) return [];
  const body = sql.slice(open + 1, close);

  const parts: string[] = [];
  let depth = 0;
  let current = "";
  let quote: string | null = null;
  for (const character of body) {
    if (quote) {
      current += character;
      if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      current += character;
      continue;
    }
    if (character === "(") depth++;
    if (character === ")") depth--;
    if (character === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim()) parts.push(current);

  const columns: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    if (!text || CONSTRAINT_START.test(text)) continue;
    const match = /^(?:'([^']+)'|"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][\w$]*))/.exec(text);
    if (match) columns.push(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]);
  }
  return columns;
}

/**
 * The column that aliases the rowid, if any.
 *
 * `INTEGER PRIMARY KEY` makes a column an alias for the rowid, and such a column is stored as NULL
 * in every record (2.6.1). ctkDICOMDatabase's `Patients.UID INTEGER PRIMARY KEY AUTOINCREMENT` is
 * exactly this, so missing it would make every patient's UID null.
 */
export function rowidAlias(sql: string, columns: string[]): string | null {
  for (const column of columns) {
    const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(
      `(?:'${escaped}'|"${escaped}"|\\b${escaped})\\s+integer\\s+primary\\s+key\\b`,
      "i",
    );
    if (pattern.test(sql)) return column;
  }
  return null;
}
