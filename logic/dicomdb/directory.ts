// Random access to the files of a DICOM database directory.
//
// Two backends, one interface, as docs/MRCOM-PLAN.md §6.2 calls for: a granted File System Access
// directory in the browser, and a path in Deno. RANDOM ACCESS rather than "read the whole file"
// matters: ctkDICOM.sql for one of the large databases the visual browser was optimized for is not
// something to slurp into memory to read eight small tables.
//
// DOM-free by structural typing: the FSA handle types are described by the shape this module uses
// rather than imported from the DOM lib, so logic/ stays importable from Deno. A real
// FileSystemDirectoryHandle satisfies them.

import { bytesAsSqliteFile, type SqliteFile } from "./sqlite.ts";

/** The part of `File` this uses. A real File satisfies it. */
export interface FileLike {
  readonly size: number;
  slice(start?: number, end?: number): FileLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The part of `FileSystemWritableFileStream` this uses. */
export interface WritableFileLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

/** The part of `FileSystemFileHandle` this uses. */
export interface FileHandleLike {
  getFile(): Promise<FileLike>;
  /** Only present when the handle was granted for writing. */
  createWritable?(options?: { keepExistingData?: boolean }): Promise<WritableFileLike>;
}

/** The part of `FileSystemDirectoryHandle` this uses. */
export interface DirectoryHandleLike {
  readonly name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<DirectoryHandleLike>;
  /** FileSystemDirectoryHandle is async-iterable; used to find a database one level down. */
  entries?(): AsyncIterableIterator<[string, { kind: string }]>;
}

/** One child of a directory. */
export interface DirectoryEntry {
  name: string;
  isDirectory: boolean;
}

/** A database directory: what the adapter needs to read from one. */
export interface DatabaseDirectory {
  /** A whole file, or null when it is absent. */
  readFile(path: string): Promise<Uint8Array | null>;
  /** Random access to a file, for the SQLite reader. Null when absent. */
  openFile(path: string): Promise<SqliteFile | null>;
  exists(path: string): Promise<boolean>;
  /** Something a user can read, for messages. */
  describe(): string;
  /**
   * Write a file, creating any directories on the way. Absent when this directory is read only.
   *
   * MRCOM never writes ctkDICOM.sql - see the header of ctk.ts. This exists so a scene save can
   * drop NEW DICOM FILES into a folder for Slicer to import, which is additive and cannot leave
   * the database inconsistent.
   */
  writeFile?(path: string, bytes: Uint8Array): Promise<void>;
  /**
   * The immediate children of a directory. Absent when the backend cannot list (HTTP).
   *
   * Used for one thing: finding `ctkDICOM.sql` when the user granted the directory ABOVE the
   * database, which is the common layout - the database directory sits beside the `dicom` tree it
   * indexes, and granting the parent is what makes both reachable at once.
   */
  list?(path?: string): Promise<DirectoryEntry[]>;
}

/** A directory that can be written to. Narrowed with `isWritable`. */
export interface WritableDirectory extends DatabaseDirectory {
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
}

/**
 * Whether this directory can be written to.
 *
 * A File System Access handle granted read-only has no createWritable, and the browser will not
 * upgrade it without another user gesture, so the UI has to be able to ask.
 *
 * @param directory any database directory
 * @returns true when writeFile is available
 */
export function isWritable(directory: DatabaseDirectory): directory is WritableDirectory {
  return typeof directory.writeFile === "function";
}

const parts = (path: string) => path.split("/").filter((p) => p.length > 0 && p !== ".");

/**
 * A granted File System Access directory.
 *
 * @param handle the directory the user picked
 * @returns a database directory
 */
export function fsaDatabaseDirectory(handle: DirectoryHandleLike): DatabaseDirectory {
  const fileHandle = async (path: string): Promise<FileHandleLike | null> => {
    const segments = parts(path);
    if (!segments.length) return null;
    let directory = handle;
    try {
      for (const segment of segments.slice(0, -1)) {
        directory = await directory.getDirectoryHandle(segment);
      }
      return await directory.getFileHandle(segments[segments.length - 1]);
    } catch {
      // NotFoundError, or a permission that was revoked: either way the file is not readable.
      return null;
    }
  };

  return {
    async readFile(path) {
      const found = await fileHandle(path);
      if (!found) return null;
      const file = await found.getFile();
      return new Uint8Array(await file.arrayBuffer());
    },
    async openFile(path) {
      const found = await fileHandle(path);
      if (!found) return null;
      const file = await found.getFile();
      return {
        // File.slice() is a view, so this reads only the pages asked for.
        read: async (offset, length) =>
          new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
        size: () => Promise.resolve(file.size),
      };
    },
    async exists(path) {
      return (await fileHandle(path)) !== null;
    },
    describe: () => handle.name || "(granted directory)",
    async list(path = "") {
      let directory = handle;
      try {
        for (const segment of parts(path)) directory = await directory.getDirectoryHandle(segment);
      } catch {
        return [];
      }
      if (!directory.entries) return [];
      const out: DirectoryEntry[] = [];
      try {
        for await (const [name, child] of directory.entries()) {
          out.push({ name, isDirectory: child.kind === "directory" });
        }
      } catch {
        // a revoked permission mid-iteration: report what was seen
      }
      return out;
    },
    async writeFile(path, bytes) {
      const segments = parts(path);
      if (!segments.length) throw new Error("writeFile: no path");
      let directory = handle;
      for (const segment of segments.slice(0, -1)) {
        directory = await directory.getDirectoryHandle(segment, { create: true });
      }
      const file = await directory.getFileHandle(segments[segments.length - 1], { create: true });
      if (!file.createWritable) {
        throw new Error(
          `${handle.name || "this directory"} was granted read-only; re-pick it with write access ` +
            `to save into it`,
        );
      }
      const stream = await file.createWritable();
      try {
        await stream.write(bytes);
      } finally {
        await stream.close();
      }
    },
  };
}

/** The Deno file APIs this uses, so the module does not depend on the Deno global being typed. */
interface DenoLike {
  readDir(path: string): AsyncIterable<{ name: string; isDirectory: boolean }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  mkdir(path: string, options: { recursive: boolean }): Promise<void>;
  stat(path: string): Promise<{ size: number }>;
  open(path: string, options: { read: boolean }): Promise<{
    seek(offset: number, whence: number): Promise<number>;
    read(buffer: Uint8Array): Promise<number | null>;
    close(): void;
  }>;
  SeekMode: { Start: number };
}

/**
 * A database directory on disk, for tests and for a server-side caller.
 *
 * @param root the database directory
 * @param deno the Deno namespace; defaults to the global
 * @returns a database directory
 */
export function denoDatabaseDirectory(root: string, deno?: DenoLike): DatabaseDirectory {
  const api = deno ?? (globalThis as unknown as { Deno: DenoLike }).Deno;
  if (!api) throw new Error("denoDatabaseDirectory needs the Deno APIs; pass them explicitly");
  const resolve = (path: string) => root.replace(/\/+$/, "") + "/" + parts(path).join("/");

  return {
    async readFile(path) {
      try {
        return await api.readFile(resolve(path));
      } catch {
        return null;
      }
    },
    async openFile(path) {
      const full = resolve(path);
      let size: number;
      try {
        size = (await api.stat(full)).size;
      } catch {
        return null;
      }
      return {
        async read(offset, length) {
          const handle = await api.open(full, { read: true });
          try {
            await handle.seek(offset, api.SeekMode.Start);
            const buffer = new Uint8Array(length);
            let filled = 0;
            while (filled < length) {
              const got = await handle.read(buffer.subarray(filled));
              if (got === null || got === 0) break;
              filled += got;
            }
            return buffer.subarray(0, filled);
          } finally {
            handle.close();
          }
        },
        size: () => Promise.resolve(size),
      };
    },
    async exists(path) {
      try {
        await api.stat(resolve(path));
        return true;
      } catch {
        return false;
      }
    },
    describe: () => root,
    async list(path = "") {
      const out: DirectoryEntry[] = [];
      try {
        for await (const entry of api.readDir(path ? resolve(path) : root)) {
          out.push({ name: entry.name, isDirectory: entry.isDirectory });
        }
      } catch {
        return [];
      }
      return out;
    },
    async writeFile(path, bytes) {
      const full = resolve(path);
      const parent = full.slice(0, full.lastIndexOf("/"));
      if (parent) await api.mkdir(parent, { recursive: true });
      await api.writeFile(full, bytes);
    },
  };
}

/**
 * A database served over HTTP, read with Range requests.
 *
 * Two reasons this exists beside the File System Access backend. A ctkDICOMDatabase published on a
 * web server is a perfectly good read-only source - the layout is just files - and, unlike a
 * directory picker, it can be driven from a test: the T3 browser harness serves
 * logic/dicomdb/fixtures/db and exercises the same adapter the picker feeds, because File System
 * Access needs a user gesture that CDP cannot synthesise.
 *
 * A server that ignores Range and returns 200 with the whole body is handled: the requested slice
 * is taken from what came back, so a plain static server still works, just less efficiently.
 *
 * Writes are OPT IN, through `write: true`, and are plain PUTs. That is what lets a browser with
 * no directory picker - Firefox and Safari have none - use this at all: a small local server in
 * front of the database directory gives both halves of the flow, and the files a save PUTs land on
 * disk where Slicer's Import can reach them. Without `write: true` the directory reports itself
 * read-only, so the save panel says so instead of failing mid-write.
 *
 * @param baseUrl the directory's URL, with or without a trailing slash
 * @param options.fetch overridable, for retry or auth
 * @param options.write true to allow PUT
 * @returns a database directory
 */
export function httpDatabaseDirectory(
  baseUrl: string,
  options: { fetch?: typeof fetch; write?: boolean } | typeof fetch = {},
): DatabaseDirectory {
  const settings = typeof options === "function" ? { fetch: options } : options;
  const fetchImpl = settings.fetch ?? fetch;
  const base = baseUrl.replace(/\/+$/, "") + "/";
  const url = (path: string) => base + parts(path).map(encodeURIComponent).join("/");

  const whole = async (path: string): Promise<Uint8Array | null> => {
    try {
      const response = await fetchImpl(url(path));
      if (!response.ok) return null;
      return new Uint8Array(await response.arrayBuffer());
    } catch {
      return null;
    }
  };

  return {
    readFile: whole,
    async openFile(path) {
      // HEAD first: a database file can be very large and the length is needed before any read.
      let size = -1;
      try {
        const head = await fetchImpl(url(path), { method: "HEAD" });
        if (!head.ok) return null;
        size = Number(head.headers.get("content-length") ?? -1);
      } catch {
        return null;
      }
      if (!(size >= 0)) {
        // No length: fall back to holding the file, which is the only correct thing left.
        const bytes = await whole(path);
        return bytes ? bytesAsSqliteFile(bytes) : null;
      }
      return {
        async read(offset, length) {
          const end = Math.min(size, offset + length) - 1;
          if (end < offset) return new Uint8Array(0);
          const response = await fetchImpl(url(path), {
            headers: { Range: `bytes=${offset}-${end}` },
          });
          if (!response.ok) throw new Error(`${url(path)}: HTTP ${response.status}`);
          const bytes = new Uint8Array(await response.arrayBuffer());
          // 206 gives exactly the range; 200 gives everything, so slice it ourselves.
          return response.status === 206 ? bytes : bytes.subarray(offset, offset + length);
        },
        size: () => Promise.resolve(size),
      };
    },
    async exists(path) {
      try {
        const response = await fetchImpl(url(path), { method: "HEAD" });
        return response.ok;
      } catch {
        return false;
      }
    },
    describe: () => baseUrl,
    ...(settings.write
      ? {
        async writeFile(path: string, bytes: Uint8Array) {
          const response = await fetchImpl(url(path), {
            method: "PUT",
            body: bytes as unknown as BodyInit,
            headers: { "content-type": "application/octet-stream" },
          });
          if (!response.ok) {
            throw new Error(`PUT ${url(path)}: HTTP ${response.status} ${response.statusText}`);
          }
        },
      }
      : {}),
  };
}

/** An in-memory directory, for tests that do not want a filesystem at all. */
export function memoryDatabaseDirectory(
  files: Record<string, Uint8Array>,
  label = "(memory)",
): DatabaseDirectory {
  const normalise = (path: string) => parts(path).join("/");
  const get = (path: string) => files[normalise(path)] ?? null;
  return {
    readFile: (path) => Promise.resolve(get(path)),
    openFile: (path) => {
      const bytes = get(path);
      if (!bytes) return Promise.resolve(null);
      return Promise.resolve({
        read: (offset: number, length: number) =>
          Promise.resolve(bytes.subarray(offset, offset + length)),
        size: () => Promise.resolve(bytes.byteLength),
      });
    },
    exists: (path) => Promise.resolve(get(path) !== null),
    describe: () => label,
    list: (path = "") => {
      const prefix = normalise(path) ? normalise(path) + "/" : "";
      const seen = new Map<string, boolean>();
      for (const key of Object.keys(files)) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash < 0) seen.set(rest, false);
        else seen.set(rest.slice(0, slash), true);
      }
      return Promise.resolve([...seen].map(([name, isDirectory]) => ({ name, isDirectory })));
    },
    writeFile: (path, bytes) => {
      files[normalise(path)] = bytes;
      return Promise.resolve();
    },
  };
}

/** The same directory with writeFile removed, for testing the read-only branch. */
export function readOnly(directory: DatabaseDirectory): DatabaseDirectory {
  const { writeFile: _ignored, ...rest } = directory;
  return rest;
}
