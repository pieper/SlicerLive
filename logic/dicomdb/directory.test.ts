// T1: the three DatabaseDirectory backends, which must behave identically.
//
// The point of the interface is that the ctk adapter cannot tell which one it has, so every test
// here runs against all three: Deno (the fixture on disk), memory, and a stub that satisfies
// DirectoryHandleLike the way a real FileSystemDirectoryHandle does. The FSA path cannot be tested
// in Deno any other way, and it is the path the browser PoC actually uses.
import { assert, assertEquals } from "../../mrson/assert.ts";
import {
  type DatabaseDirectory,
  type DirectoryHandleLike,
  denoDatabaseDirectory,
  type FileHandleLike,
  type FileLike,
  fsaDatabaseDirectory,
  memoryDatabaseDirectory,
} from "./directory.ts";

const FIXTURES = new URL("./fixtures/db/", import.meta.url).pathname;

/** A File System Access stand-in over a flat path map, as a browser would present it. */
function stubHandle(files: Record<string, Uint8Array>, name = "stub-db"): DirectoryHandleLike {
  const makeFile = (bytes: Uint8Array): FileLike => ({
    size: bytes.byteLength,
    slice: (start = 0, end = bytes.byteLength) => makeFile(bytes.subarray(start, end)),
    arrayBuffer: () =>
      Promise.resolve(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      ),
  });
  const at = (prefix: string): DirectoryHandleLike => ({
    name: prefix === "" ? name : prefix.replace(/\/$/, "").split("/").pop()!,
    getDirectoryHandle(child) {
      const next = `${prefix}${child}/`;
      if (!Object.keys(files).some((p) => p.startsWith(next))) {
        return Promise.reject(new Error("NotFoundError"));
      }
      return Promise.resolve(at(next));
    },
    getFileHandle(child) {
      const bytes = files[prefix + child];
      if (!bytes) return Promise.reject(new Error("NotFoundError"));
      const handle: FileHandleLike = { getFile: () => Promise.resolve(makeFile(bytes)) };
      return Promise.resolve(handle);
    },
  });
  return at("");
}

const CONTENT = new TextEncoder().encode("0123456789abcdef");

async function backends(): Promise<[string, DatabaseDirectory][]> {
  const files = {
    "top.bin": CONTENT,
    "dicom/aa/bb/one.dcm": new TextEncoder().encode("instance"),
  };
  const root = await Deno.makeTempDir({ prefix: "dicomdb-dir-" });
  await Deno.writeFile(`${root}/top.bin`, CONTENT);
  await Deno.mkdir(`${root}/dicom/aa/bb`, { recursive: true });
  await Deno.writeFile(`${root}/dicom/aa/bb/one.dcm`, files["dicom/aa/bb/one.dcm"]);
  return [
    ["deno", denoDatabaseDirectory(root)],
    ["memory", memoryDatabaseDirectory(files, "mem-db")],
    ["fsa", fsaDatabaseDirectory(stubHandle(files))],
  ];
}

Deno.test("directory: every backend reads a whole file", async () => {
  for (const [kind, dir] of await backends()) {
    assertEquals(await dir.readFile("top.bin"), CONTENT, kind);
    assertEquals(
      new TextDecoder().decode((await dir.readFile("dicom/aa/bb/one.dcm"))!),
      "instance",
      kind,
    );
  }
});

Deno.test("directory: a missing file is null, not a throw", async () => {
  for (const [kind, dir] of await backends()) {
    assertEquals(await dir.readFile("nope.bin"), null, kind);
    assertEquals(await dir.openFile("nope.bin"), null, kind);
    // A missing intermediate directory is the FSA failure that differs from a missing leaf.
    assertEquals(await dir.readFile("missing/dir/file.dcm"), null, kind);
    assertEquals(await dir.exists("nope.bin"), false, kind);
    assertEquals(await dir.exists("top.bin"), true, kind);
  }
});

Deno.test("directory: random access returns exactly the requested range", async () => {
  for (const [kind, dir] of await backends()) {
    const file = (await dir.openFile("top.bin"))!;
    assert(file, kind);
    assertEquals(await file.size(), 16, kind);
    assertEquals(new TextDecoder().decode(await file.read(0, 4)), "0123", kind);
    assertEquals(new TextDecoder().decode(await file.read(10, 6)), "abcdef", kind);
    // A read past the end is short, never an error: the SQLite reader relies on getting what
    // exists rather than having to probe the length first.
    const tail = await file.read(12, 99);
    assertEquals(new TextDecoder().decode(tail), "cdef", kind);
  }
});

Deno.test("directory: a leading ./ or a doubled slash resolves the same", async () => {
  for (const [kind, dir] of await backends()) {
    assertEquals(await dir.readFile("./top.bin"), CONTENT, kind);
    assertEquals(await dir.readFile("dicom//aa/bb/one.dcm") !== null, true, kind);
  }
});

Deno.test("directory: describe() names something a user recognises", async () => {
  const found = (await backends()).map(([kind, dir]) => [kind, dir.describe()]);
  assertEquals(found[1], ["memory", "mem-db"]);
  assertEquals(found[2], ["fsa", "stub-db"]);
  assert(found[0][1].includes("dicomdb-dir-"), `deno describe: ${found[0][1]}`);
});

Deno.test("directory: the Deno backend reads the committed fixture database", async () => {
  const dir = denoDatabaseDirectory(FIXTURES);
  const file = (await dir.openFile("ctkDICOM.sql"))!;
  assert(file, "fixture ctkDICOM.sql opens");
  // The SQLite header magic, read without slurping the file.
  assertEquals(new TextDecoder().decode(await file.read(0, 15)), "SQLite format 3");
  assert((await file.size()) > 4096, "fixture has real pages");
  assertEquals(await dir.exists("thumbs"), true);
});

Deno.test("directory: the Deno namespace can be injected", async () => {
  // Albula runs in Deno but a bundled browser build must not reference the global, so the
  // namespace is a parameter. An injected one has to be the one actually used.
  let opened = "";
  const dir = denoDatabaseDirectory("/root", {
    readFile: (path) => {
      opened = path;
      return Promise.resolve(CONTENT);
    },
    stat: () => Promise.resolve({ size: 16 }),
    open: () => Promise.reject(new Error("not used here")),
    SeekMode: { Start: 0 },
  });
  assertEquals(await dir.readFile("sub/file.bin"), CONTENT);
  assertEquals(opened, "/root/sub/file.bin");
});
