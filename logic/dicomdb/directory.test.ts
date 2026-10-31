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
  httpDatabaseDirectory,
  isWritable,
  memoryDatabaseDirectory,
  readOnly,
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
    getDirectoryHandle(child, options) {
      const next = `${prefix}${child}/`;
      if (!options?.create && !Object.keys(files).some((p) => p.startsWith(next))) {
        return Promise.reject(new Error("NotFoundError"));
      }
      return Promise.resolve(at(next));
    },
    getFileHandle(child, options) {
      const bytes = files[prefix + child];
      if (!bytes && !options?.create) return Promise.reject(new Error("NotFoundError"));
      // No createWritable: this models a handle granted with mode "read", which is what the
      // directory picker gives unless write access was asked for.
      const handle: FileHandleLike = {
        getFile: () => Promise.resolve(makeFile(bytes ?? new Uint8Array(0))),
      };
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
    writeFile: () => Promise.reject(new Error("not used here")),
    mkdir: () => Promise.resolve(),
    stat: () => Promise.resolve({ size: 16 }),
    open: () => Promise.reject(new Error("not used here")),
    SeekMode: { Start: 0 },
  });
  assertEquals(await dir.readFile("sub/file.bin"), CONTENT);
  assertEquals(opened, "/root/sub/file.bin");
});

/** A fetch over a path map, with Range support switchable, standing in for a static server. */
function stubFetch(files: Record<string, Uint8Array>, ranges = true): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const href = String(typeof input === "string" ? input : (input as URL).toString());
    const path = decodeURIComponent(href.replace(/^https?:\/\/[^/]+\/db\/?/, ""));
    const bytes = files[path];
    if (!bytes) return Promise.resolve(new Response(null, { status: 404 }));
    if (init?.method === "HEAD") {
      return Promise.resolve(
        new Response(null, { status: 200, headers: { "content-length": String(bytes.byteLength) } }),
      );
    }
    const range = new Headers(init?.headers).get("Range");
    if (range && ranges) {
      const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
      const slice = bytes.subarray(Number(from), Number(to) + 1);
      return Promise.resolve(new Response(slice as unknown as BodyInit, { status: 206 }));
    }
    // A server that ignores Range: 200 with the whole body.
    return Promise.resolve(new Response(bytes as unknown as BodyInit, { status: 200 }));
  }) as unknown as typeof fetch;
}

Deno.test("directory: the HTTP backend reads ranges", async () => {
  const files = { "top.bin": CONTENT, "dicom/aa/bb/one.dcm": new TextEncoder().encode("instance") };
  const dir = httpDatabaseDirectory("https://example.invalid/db/", stubFetch(files));
  assertEquals(dir.describe(), "https://example.invalid/db/");
  assertEquals(await dir.readFile("top.bin"), CONTENT);
  assertEquals(await dir.exists("dicom/aa/bb/one.dcm"), true);
  assertEquals(await dir.exists("nope"), false);
  assertEquals(await dir.readFile("nope"), null);
  assertEquals(await dir.openFile("nope"), null);

  const file = (await dir.openFile("top.bin"))!;
  assertEquals(await file.size(), 16);
  assertEquals(new TextDecoder().decode(await file.read(10, 6)), "abcdef");
  // A read past the end asks only for what exists, so the server cannot 416.
  assertEquals(new TextDecoder().decode(await file.read(12, 99)), "cdef");
  assertEquals((await file.read(16, 8)).byteLength, 0);
});

Deno.test("directory: a server that ignores Range still works", async () => {
  // Plenty of static servers answer 200 with the whole body. Slicing what came back is less
  // efficient but must not be WRONG, or the SQLite reader decodes the wrong page.
  const dir = httpDatabaseDirectory("https://example.invalid/db", stubFetch({ "top.bin": CONTENT }, false));
  const file = (await dir.openFile("top.bin"))!;
  assertEquals(new TextDecoder().decode(await file.read(4, 4)), "4567");
  assertEquals(new TextDecoder().decode(await file.read(0, 2)), "01");
});

Deno.test("directory: only some backends can be written to", async () => {
  const files: Record<string, Uint8Array> = {};
  const memory = memoryDatabaseDirectory(files, "mem");
  assertEquals(isWritable(memory), true);
  assert(isWritable(memory), "narrowing");
  await memory.writeFile("MRCOM/2026/scene.dcm", CONTENT);
  assertEquals(files["MRCOM/2026/scene.dcm"], CONTENT);
  assertEquals(await memory.readFile("MRCOM/2026/scene.dcm"), CONTENT);

  // HTTP is read-only UNLESS writes were asked for, and a read-only FSA grant has to look
  // read-only too so the UI can ask for write access with a fresh user gesture rather than fail
  // mid-save.
  assertEquals(isWritable(httpDatabaseDirectory("https://example.invalid/db")), false);
  assertEquals(isWritable(readOnly(memory)), false);
});

Deno.test("directory: HTTP writes are opt in, and are PUTs", async () => {
  const files: Record<string, Uint8Array> = {};
  const puts: string[] = [];
  const impl = ((input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+\/db\/?/, "");
    if (init?.method === "PUT") {
      puts.push(path);
      files[decodeURIComponent(path)] = new Uint8Array(init.body as ArrayBuffer);
      return Promise.resolve(new Response(null, { status: 201 }));
    }
    return Promise.resolve(new Response(null, { status: 405 }));
  }) as unknown as typeof fetch;

  const writable = httpDatabaseDirectory("https://example.invalid/db", { fetch: impl, write: true });
  assertEquals(isWritable(writable), true);
  assert(isWritable(writable), "narrowing");
  await writable.writeFile("MRCOM/20261031-120000/scene.dcm", CONTENT);
  // Each path segment is encoded separately, so the slashes stay slashes.
  assertEquals(puts, ["MRCOM/20261031-120000/scene.dcm"]);
  assertEquals(files["MRCOM/20261031-120000/scene.dcm"], CONTENT);

  // A refusal carries the status, because a half-written save folder is worth noticing.
  const refusing = httpDatabaseDirectory("https://example.invalid/db", {
    fetch: (() => Promise.resolve(new Response(null, { status: 403, statusText: "Forbidden" }))) as unknown as typeof fetch,
    write: true,
  });
  let message = "";
  try {
    await refusing.writeFile!("x.dcm", CONTENT);
  } catch (error) {
    message = (error as Error).message;
  }
  assert(message.includes("403") && message.includes("PUT"), message);
});

Deno.test("directory: the Deno backend creates the folders a save needs", async () => {
  const root = await Deno.makeTempDir({ prefix: "dicomdb-write-" });
  const dir = denoDatabaseDirectory(root);
  assert(isWritable(dir), "a path on disk is writable");
  await dir.writeFile("MRCOM/20261031-120000/scene.dcm", CONTENT);
  assertEquals(await Deno.readFile(`${root}/MRCOM/20261031-120000/scene.dcm`), CONTENT);
  assertEquals(await dir.readFile("MRCOM/20261031-120000/scene.dcm"), CONTENT);
});

Deno.test("directory: a read-only FSA grant says so instead of failing late", async () => {
  // A handle from showDirectoryPicker({ mode: "read" }) has no createWritable, and the browser
  // will not upgrade it without another user gesture.
  const handle = stubHandle({ "ctkDICOM.sql": CONTENT });
  const dir = fsaDatabaseDirectory(handle);
  let message = "";
  try {
    await dir.writeFile!("MRCOM/x.dcm", CONTENT);
  } catch (error) {
    message = (error as Error).message;
  }
  assert(message.includes("read-only"), message);
  assert(message.includes("write access"), "it has to say what the user should do");
});
