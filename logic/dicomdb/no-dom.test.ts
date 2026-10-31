// T1: logic/dicomdb/* must stay DOM-free, for the same reason logic/mrcom/* must
// (logic/mrcom/no-dom.test.ts has the full rationale): SlicerAlbula is a Deno desktop app and
// reads its ctkDICOMDatabase-layout databases from its server.
//
// This directory is the interesting case, because its browser backend wraps File System Access
// handles. Those are described STRUCTURALLY in directory.ts rather than imported from the DOM lib,
// which is what keeps the module importable from Deno; this test is what keeps that true.
import { assert, assertEquals } from "../../mrson/assert.ts";

const MODULES = ["./sqlite.ts", "./directory.ts", "./ctk.ts"];
const DOM_GLOBALS = ["document", "window", "HTMLCanvasElement", "navigator", "localStorage"];

Deno.test("every logic/dicomdb module imports with the DOM globals deleted", async () => {
  const removed: [string, unknown][] = [];
  const target = globalThis as unknown as Record<string, unknown>;
  for (const name of DOM_GLOBALS) {
    if (!(name in target)) continue;
    removed.push([name, target[name]]);
    try {
      delete target[name];
    } catch {
      removed.pop(); // non-configurable; the source scan below still covers it
    }
  }
  try {
    for (const path of MODULES) {
      const module = await import(path);
      assert(Object.keys(module).length > 0, `${path} exported nothing - did it fail to initialize?`);
    }
  } finally {
    for (const [name, value] of removed) target[name] = value;
  }
});

Deno.test("no logic/dicomdb source mentions a DOM identifier or type", async () => {
  const here = new URL(".", import.meta.url).pathname;
  const offenders: string[] = [];
  for await (const entry of Deno.readDir(here)) {
    if (!entry.isFile || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    const code = (await Deno.readTextFile(here + entry.name))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
    for (const name of ["document", "window", "HTMLCanvasElement", "localStorage"]) {
      if (new RegExp(`\\b${name}\\b`).test(code)) offenders.push(`${entry.name} mentions ${name}`);
    }
    // The FSA types must be the local structural ones, not the DOM lib's: referring to the real
    // names would make the module need `lib: dom` and so unusable from Deno.
    if (/\bFileSystem(Directory|File)Handle\b/.test(code)) {
      offenders.push(`${entry.name} names a DOM FileSystem*Handle type instead of the local *Like`);
    }
  }
  assertEquals(offenders, [], "logic/dicomdb must stay importable from Deno:\n  " + offenders.join("\n  "));
});
