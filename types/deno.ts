// The registry in Deno: the compiler from npm, its library files and the prelude from disk.
import ts from "npm:typescript@5.6.3";
import { TypeRegistry } from "./registry.ts";

const here = new URL(".", import.meta.url).pathname;
export const CORE = ["markup", "segmentation", "interaction"];

/** The ES2022 library declarations the checker needs, by file name. */
export function readLibs(): Record<string, string> {
  const dir = ts.getDefaultLibFilePath({}).replace(/\/[^/]+$/, ""), out: Record<string, string> = {};
  const add = (name: string) => { if (out[name] !== undefined) return; out[name] = Deno.readTextFileSync(`${dir}/${name}`); for (const m of out[name].matchAll(/\/\/\/\s*<reference lib="([^"]+)"/g)) add(`lib.${m[1]}.d.ts`); };
  add("lib.es2022.d.ts");
  return out;
}
export const compilerPath = () => ts.getDefaultLibFilePath({}).replace(/\/[^/]+$/, "/typescript.js");
export const read = (rel: string) => Deno.readTextFileSync(here + rel);

/** A registry with the core node types defined. */
export function coreRegistry(): TypeRegistry {
  const reg = new TypeRegistry(ts, readLibs(), read("prelude.d.ts"));
  for (const name of CORE) { const r = reg.define(read(`core/${name}.ts`), { layer: "core" }); if (!r.ok) throw new Error(`core/${name}.ts:\n${r.diagnostics.map((d) => `  ${d.line}:${d.col} ${d.message}`).join("\n")}`); }
  return reg;
}
export { ts };
