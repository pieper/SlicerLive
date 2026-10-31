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

import type { SqliteFile } from "./sqlite.ts";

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
    async writeFile(path, bytes) {
      const full = resolve(path);
      const parent = full.slice(0, full.lastIndexOf("/"));
      if (parent) await api.mkdir(parent, { recursive: true });
      await api.writeFile(full, bytes);
    },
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
