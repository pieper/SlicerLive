// The class model of the code, for the explorer's class browser:
//
//   deno run -A explorer/classes.ts      -> explorer/dist/classes.json
//
// Uses the TypeScript checker, so every relation is resolved, not guessed from names: which
// interface a class member implements, who calls a member, who creates a type, what a type holds.
// SlicerLive has almost no `extends`; its "class hierarchy" is interfaces (protocols) and the
// classes, object literals and factory functions that implement them, so all three are recorded.
import ts from "npm:typescript@5.6.3";
import { extract, type Model } from "./extract.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

export type { ClassModel, Maker, Member, Ref, TypeDecl } from "./classmodel.ts";
import { type ClassModel, modelOfProgram } from "./classmodel.ts";

export function extractClasses(files: string[], root = ROOT): ClassModel {
  const abs = files.map((f) => `${root}/${f}`);
  const program = ts.createProgram(abs, {
    allowImportingTsExtensions: true, noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, strict: false, lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
  });
  const tracked = new Set(abs);
  return modelOfProgram(ts, program, tracked, (sf) => sf.fileName.slice(root.length + 1));
}

/** The files of the architecture model that the checker can read (this repo's TypeScript). */
export const classFiles = (model: Model) => [...model.modules.filter((m) => m.id.endsWith(".ts") && !m.id.includes(":")).map((m) => m.id), "api/sl.d.ts"];

if (import.meta.main) {
  const t0 = performance.now();
  const cm = extractClasses(classFiles(await extract()));
  await Deno.mkdir(new URL("./dist/", import.meta.url), { recursive: true });
  await Deno.writeTextFile(new URL("./dist/classes.json", import.meta.url), JSON.stringify(cm));
  const n = (r: string) => cm.types.filter((t) => t.role === r).length;
  console.log(`${cm.files} files in ${((performance.now() - t0) / 1000).toFixed(1)}s: ${n("class")} classes, ${n("protocol")} protocols, ${n("record")} records, ${cm.makers.length} makers, ${cm.refs.length} member uses`);
  const impl = new Map<string, number>();
  for (const t of cm.types) for (const i of [...t.implements, ...t.extends]) impl.set(i, (impl.get(i) ?? 0) + 1);
  for (const m of cm.makers) if (m.how === "literal") impl.set(m.type, (impl.get(m.type) ?? 0) + 1);
  console.log("most implemented:", [...impl].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k.split("#").pop()} ${v}`).join(", "));
  console.log("dynamic classes:", cm.types.filter((t) => t.dynamic).map((t) => t.id).join(", ") || "none");
  console.log("extends:", cm.types.filter((t) => t.kind === "class" && t.extends.length).map((t) => `${t.name}<${t.extends.map((e) => e.split("#").pop())}`).join(", "));
}
