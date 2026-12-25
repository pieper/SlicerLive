// Build the architecture model from the code:   deno run -A explorer/extract.ts
//
// Writes explorer/dist/model.json. Nothing in the model is drawn by hand: modules, imports and
// exports come from the source files, the registries (field kinds, displayable managers and the
// node types they observe, commands, mrson node types, the sl API) come from the declarations
// that define them, and what each app uses is the closure of its imports plus the sl members
// its script touches. Only the layer rules (layers.ts) are written by a person.
import { APPS, generation, type Kind, LAYER_INDEX, LAYERS, place } from "./layers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SIBLINGS: Record<string, string> = { "PCCT-Reader": `${ROOT}/../PCCT-Reader` };
const SCAN = ["render", "logic", "algorithms", "mrson", "api", "examples", "server", "desktop", "ModuleServer"];
const SKIP = /(^|\/)(vendor|dist|node_modules|work|data|worker|fixtures|l0-out[^/]*|legacy|build)\//;

export interface Export { name: string; kind: string; line: number; doc: string }
export interface Module {
  id: string; layer: string; kind: Kind; lines: number; exports: Export[];
  fieldKind?: string; managers?: { name: string; line: number; types: string[] }[]; cmds?: { name: string; line: number }[];
  external?: boolean;
  /** v0: a demo from before the shared API. v1: built on sl. Absent for library code. */
  gen?: "v0" | "v1";
}
export interface Edge { from: string; to: string; line: number; dynamic?: boolean }
export interface SlMember { path: string; type: string; line: number; doc: string; call: boolean; readonly: boolean }
export interface App { id: string; name: string; entry: string; note?: string; modules: string[]; sl: string[]; missing: string[] }
export interface Model {
  generated: string; layers: typeof LAYERS; modules: Module[]; edges: Edge[];
  nodeTypes: { name: string; fields: string[] }[]; sl: SlMember[]; apps: App[];
  unplaced: string[]; missing: { from: string; spec: string; line: number }[];
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

async function* walk(dir: string, rel: string): AsyncGenerator<string> {
  for await (const e of Deno.readDir(dir)) {
    const p = `${rel}/${e.name}`;
    if (e.isDirectory) { if (!SKIP.test(p + "/")) yield* walk(`${dir}/${e.name}`, p); }
    else if (/\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name)) yield p;
    else if (/^api\/examples\/.*\.html$/.test(p)) yield p;
  }
}

const exists = async (p: string) => { try { return (await Deno.stat(p)).isFile; } catch { return false; } };

/** Import specifiers of a source text, with the line of each. */
export function importsOf(text: string): { spec: string; line: number; dynamic: boolean }[] {
  const out: { spec: string; line: number; dynamic: boolean }[] = [];
  const add = (re: RegExp, dynamic: boolean) => {
    for (const m of text.matchAll(re)) out.push({ spec: m[1], line: lineOf(text, m.index! + m[0].length - 1), dynamic });
  };
  add(/(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;'"]*?\sfrom\s*["']([^"']+)["']/g, false);
  add(/(?:^|\n)\s*import\s*["']([^"']+)["']/g, false);
  add(/\bimport\(\s*["']([^"']+)["']\s*\)/g, true);
  return out;
}

/** Exported declarations with the first line of their doc comment. */
export function exportsOf(text: string): Export[] {
  const lines = text.split("\n");
  const out: Export[] = [];
  lines.forEach((l, i) => {
    const m = l.match(/^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|function\*?|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
    if (!m) return;
    let doc = "", j = i - 1;
    while (j >= 0 && /^\s*(\*|\/\/|\/\*\*)/.test(lines[j])) j--;
    const block = lines.slice(j + 1, i).map((s) => s.replace(/^\s*(\/\*\*|\*\/|\*|\/\/)\s?/, "").replace(/\*\/\s*$/, "").trim()).filter(Boolean);
    if (block.length) doc = block.join(" ").split(/(?<=\.)\s/)[0].slice(0, 200);
    out.push({ name: m[2], kind: m[1].replace("*", ""), line: i + 1, doc });
  });
  return out;
}

/** The sl API as dotted paths, read from the interfaces in api/sl.d.ts starting at `Sl`. */
export function slMembers(dts: string): SlMember[] {
  const ifaces = new Map<string, { name: string; type: string; line: number; doc: string; call: boolean; readonly: boolean }[]>();
  const lines = dts.split("\n");
  let cur: string | null = null, doc: string[] = [];
  lines.forEach((l, i) => {
    const open = l.match(/^export interface (\w+)/);
    if (open) { cur = open[1]; ifaces.set(cur, []); doc = []; return; }
    if (cur === null) return;
    if (/^}/.test(l)) { cur = null; return; }
    const c = l.match(/^\s*(?:\/\*\*|\*|\/\/)\s?(.*?)(?:\*\/)?\s*$/);
    if (c && !/^\s*\w/.test(l)) { if (c[1]) doc.push(c[1].trim()); return; }
    const m = l.match(/^\s{2}(readonly\s+)?(\w+)(\??)(\([^]*?\))?\s*:\s*(.+?);?\s*$/);
    if (m) { ifaces.get(cur)!.push({ name: m[2], type: m[5], line: i + 1, doc: doc.join(" "), call: !!m[4], readonly: !!m[1] }); doc = []; }
    else if (!l.trim()) doc = [];
  });
  const out: SlMember[] = [];
  const visit = (iface: string, prefix: string, seen: string[]) => {
    for (const m of ifaces.get(iface) ?? []) {
      const path = `${prefix}.${m.name}`;
      out.push({ path, type: m.type, line: m.line, doc: m.doc, call: m.call, readonly: m.readonly });
      const t = m.type.match(/^(?:readonly\s+)?(\w+)(?:\[\])?$/)?.[1];
      if (t && ifaces.has(t) && !seen.includes(t) && !m.call) visit(t, path, [...seen, t]);
    }
  };
  visit("Sl", "sl", ["Sl"]);
  return out;
}

async function resolve(from: string, spec: string): Promise<string | null | undefined> {
  // undefined: not ours (npm:, https:, jsr:, node:). null: ours but missing. string: module id.
  const repo = from.includes(":") ? from.split(":")[0] : "";
  const base = repo ? SIBLINGS[repo] : ROOT;
  const fromPath = repo ? from.split(":")[1] : from;
  let abs: string;
  if (spec.startsWith("@slicerlive/")) abs = `${ROOT}/${spec.slice(12)}`;
  else if (spec.startsWith(".")) abs = new URL(spec, `file://${base}/${fromPath}`).pathname;
  else return undefined;
  if (abs.endsWith("/api/dist/slicerlive.js")) abs = `${ROOT}/api/mod.ts`; // the bundle an sl page loads
  if (!abs.endsWith(".ts") && !(await exists(abs)) && await exists(abs.replace(/\.js$/, ".ts"))) abs = abs.replace(/\.js$/, ".ts");
  if (!(await exists(abs))) return null;
  // SKIP is matched against the path INSIDE the repo: a checkout under a directory that happens to
  // be called work/ or data/ (GitHub Actions: /home/runner/work/...) is not vendored code.
  const inRepo = abs.startsWith(ROOT + "/") ? abs.slice(ROOT.length + 1) : abs;
  if (!/\.(ts|html)$/.test(abs) || SKIP.test(inRepo)) return undefined; // vendored or built code is not ours to map
  if (abs.startsWith(ROOT + "/")) return abs.slice(ROOT.length + 1);
  for (const [name, dir] of Object.entries(SIBLINGS)) {
    const real = await Deno.realPath(dir).catch(() => dir);
    if (abs.startsWith(real + "/")) return `${name}:${abs.slice(real.length + 1)}`;
  }
  return undefined;
}

export async function extract(): Promise<Model> {
  const modules = new Map<string, Module>();
  const edges: Edge[] = [], unplaced: string[] = [], missing: Model["missing"] = [];
  const texts = new Map<string, string>();
  const queue: string[] = [];
  for (const d of SCAN) for await (const p of walk(`${ROOT}/${d}`, d)) queue.push(p);
  for (const a of APPS) if (a.entry.includes(":") && await exists(`${SIBLINGS[a.entry.split(":")[0]]}/${a.entry.split(":")[1]}`)) queue.push(a.entry);

  while (queue.length) {
    const id = queue.shift()!;
    if (modules.has(id)) continue;
    const ext = id.includes(":");
    const text = await Deno.readTextFile(ext ? `${SIBLINGS[id.split(":")[0]]}/${id.split(":")[1]}` : `${ROOT}/${id}`);
    texts.set(id, text);
    const placed = ext ? { layer: "app", kind: "app" as Kind } : place(id);
    if (!placed) { unplaced.push(id); continue; }
    const src = id.endsWith(".html") ? [...text.matchAll(/<script[^>]*type="module"[^>]*>([^]*?)<\/script>/g)].map((m) => "\n".repeat(lineOf(text, m.index!) - 1) + m[1]).join("\n") : text;
    const mod: Module = { id, ...placed, lines: text.split("\n").length, exports: id.endsWith(".html") ? [] : exportsOf(text) };
    if (ext) mod.external = true;
    const gen = generation(id); if (gen) mod.gen = gen;
    const fk = text.match(/readonly kind = "(\w+)"/);
    if (fk && placed.kind === "field") mod.fieldKind = fk[1];
    // each `interestedTypes = [...]` belongs to the class declared most recently above it
    const mgrs = [...text.matchAll(/\n\s+interestedTypes\s*=\s*\[([^\]]*)\]/g)].map((m) => {
      const cls = [...text.slice(0, m.index!).matchAll(/(?:^|\n)(?:export\s+)?class (\w+)/g)].pop()!;
      return { name: cls[1], line: lineOf(text, cls.index! + 1), types: [...m[1].matchAll(/"(\w+)"/g)].map((x) => x[1]) };
    });
    if (mgrs.length) mod.managers = mgrs;
    const cmds = [...text.matchAll(/registerCmd\(\s*"([^"]+)"/g)].map((m) => ({ name: m[1], line: lineOf(text, m.index!) }));
    if (cmds.length) mod.cmds = cmds;
    modules.set(id, mod);
    for (const im of importsOf(src)) {
      const to = await resolve(id, im.spec);
      if (to === undefined) continue;
      if (to === null) { missing.push({ from: id, spec: im.spec, line: im.line }); continue; }
      edges.push({ from: id, to, line: im.line, ...(im.dynamic ? { dynamic: true } : {}) });
      if (!modules.has(to)) queue.push(to);
    }
  }
  const live = edges.filter((e) => modules.has(e.from) && modules.has(e.to));

  const schema = JSON.parse(await Deno.readTextFile(`${ROOT}/mrson/schema/mrson-core.schema.json`));
  const nodeTypes = Object.entries(schema.types as Record<string, unknown>).filter(([k]) => !k.startsWith("_"))
    .map(([name, v]) => ({ name, fields: v && typeof v === "object" ? Object.keys(v as object).filter((k) => !k.startsWith("_")) : [] }));

  const sl = slMembers(await Deno.readTextFile(`${ROOT}/api/sl.d.ts`));
  const slPaths = new Set(sl.map((m) => m.path));

  const out = new Map<string, string[]>();
  for (const e of live) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e.to);
  const apps: App[] = [];
  for (const a of APPS) {
    if (!modules.has(a.entry)) continue;
    const seen = new Set<string>([a.entry]), stack = [a.entry];
    while (stack.length) for (const t of out.get(stack.pop()!) ?? []) if (!seen.has(t)) { seen.add(t); stack.push(t); }
    const used = new Set<string>();
    if (a.entry.endsWith(".html")) {
      for (const m of texts.get(a.entry)!.matchAll(/\bsl((?:\.[A-Za-z_]\w*)+)/g)) {
        // longest prefix that is a real member: sl.volume.rendering.opacity, or sl.view from sl.view(...).el
        const parts = m[1].slice(1).split(".");
        for (let n = parts.length; n > 0; n--) { const p = "sl." + parts.slice(0, n).join("."); if (slPaths.has(p)) { used.add(p); break; } }
      }
    }
    apps.push({ ...a, modules: [...seen].sort(), sl: [...used].sort(), missing: missing.filter((m) => seen.has(m.from)).map((m) => `${m.from}:${m.line} ${m.spec}`) });
  }

  return {
    generated: new Date().toISOString(), layers: LAYERS,
    modules: [...modules.values()].sort((a, b) => a.id.localeCompare(b.id)), edges: live,
    nodeTypes, sl, apps, unplaced: unplaced.sort(), missing,
  };
}

/** Imports that point from a lower layer up to a higher one: the edges a layered design forbids. */
export function upward(model: Model): Edge[] {
  const layer = new Map(model.modules.map((m) => [m.id, m.layer]));
  return model.edges.filter((e) => LAYER_INDEX[layer.get(e.from)!] < LAYER_INDEX[layer.get(e.to)!]);
}

if (import.meta.main) {
  const model = await extract();
  await Deno.mkdir(`${ROOT}/explorer/dist`, { recursive: true });
  await Deno.writeTextFile(`${ROOT}/explorer/dist/model.json`, JSON.stringify(model));
  const per = (id: string) => model.modules.filter((m) => m.layer === id).length;
  console.log(`${model.modules.length} modules, ${model.edges.length} imports, ${model.sl.length} sl members, ${model.nodeTypes.length} node types`);
  for (const l of [...LAYERS].reverse()) console.log(`  ${l.name.padEnd(26)} ${per(l.id)}`);
  for (const a of model.apps) {
    const byLayer = LAYERS.map((l) => a.modules.filter((id) => model.modules.find((m) => m.id === id)!.layer === l.id).length);
    console.log(`  app ${a.name.padEnd(24)} ${String(a.modules.length).padStart(3)} modules  [${byLayer.join(" ")}]  sl:${a.sl.length}${a.missing.length ? "  MISSING " + a.missing.join("; ") : ""}`);
  }
  const up = upward(model);
  console.log(`${up.length} upward imports` + (model.unplaced.length ? `, ${model.unplaced.length} unplaced: ${model.unplaced.join(", ")}` : ""));
}
