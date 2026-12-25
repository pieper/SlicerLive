// Shape C: a node kind is data. Fields, commands and computed values are a JSON document whose
// behaviour is written as expressions.
import type { Adapter } from "./adapter.ts";

export const doc = () => `You define node kinds by writing a JSON document: one kind object, or an array of them. There is no code file; behaviour is given as JavaScript expressions inside strings. Your answer is the JSON text.

\`\`\`ts
interface Kind {
  name: string;
  /** A built-in kind ("markup", "segmentation") or one defined earlier in the array. */
  extends?: string;
  fields?: Record<string, FieldSpec>;
  commands?: Record<string, Command>;
  /** Computed values: name -> expression. */
  queries?: Record<string, string>;
}
type FieldSpec =
  | { type: "string" | "number" | "int" | "boolean"; default?: unknown; optional?: true }
  | { type: "enum"; values: string[]; default?: string; optional?: true }
  | { type: "array" | "object"; default?: unknown; optional?: true }
  | { type: "ref"; many?: true };          // a link to another node; with many, a list that starts empty
interface Command {
  /** Parameter names. A trailing "?" marks one optional: ["position", "label?"]. */
  params?: string[];
  /** Checked first, in order: [expression, message]. The command is refused with the message when the expression is false. */
  require?: [string, string][];
  /** Then run the parent kind's command of the same name with the same arguments. */
  base?: true;
  /** Then assign fields, in order: field -> expression for its new value. */
  set?: Record<string, string>;
}
\`\`\`

An expression is one JavaScript expression. In scope: the node's fields and its computed values (own and inherited) by name, \`id\`, the command's parameters by name (undefined when not given; a parameter hides a field of the same name, which is then read as \`node.name\`), \`ref("field")\` which gives the linked node (or an array of them for a many link) whose fields, computed values and \`id\` can be read, and the standard globals (Math, Object, Number, String, Array, JSON).

Built-in kinds:
- "markup": fields markupType ("fiducial" | "line" | "angle" | "curve" | "closedCurve" | "plane" | "roi", default "fiducial"), controlPoints (array of { position: [x, y, z], label? }, default []), locked (boolean, default false), visible (boolean, default true); commands addControlPoint(position, label?), setControlPoint(index, position), removeControlPoint(index); computed length (summed distance along the control points, mm).
- "segmentation": fields segments (array of { labelValue: int, name: string, color?, visible? }, default []), visible (boolean, default true), opacity (number, optional); commands setSegmentVisible(labelValue, visible), renameSegment(labelValue, name).

Rules: a command changes only its own node; a kind's commands and computed values override its parent's of the same name.`;

type Node = Record<string, unknown> & { id: string; kind: string };
interface Command { params?: string[]; require?: [string, string][]; base?: true; set?: Record<string, string>; native?: (n: Record<string, never>, a: Record<string, never>) => void }
interface Kind { name: string; extends?: string; fields: Record<string, Record<string, unknown>>; commands: Record<string, Command>; queries: Record<string, string | ((n: Record<string, never>) => unknown)> }

export function adapter(): Adapter {
  const kinds = new Map<string, Kind>(), nodes = new Map<string, Node>();
  const chain = (k: string): Kind[] => { const out: Kind[] = []; for (let c = kinds.get(k); c; c = c.extends ? kinds.get(c.extends) : undefined) out.push(c); return out; };
  const fieldsOf = (k: string) => Object.assign({}, ...chain(k).reverse().map((c) => c.fields)) as Kind["fields"];
  const checkField = (name: string, f: Record<string, unknown>, v: unknown) => {
    if (v === undefined) { if (!f.optional && f.default === undefined && f.type !== "ref") throw new Error(`${name}: required`); return; }
    const ok = f.type === "string" ? typeof v === "string" : f.type === "number" ? typeof v === "number" : f.type === "int" ? Number.isInteger(v) : f.type === "boolean" ? typeof v === "boolean"
      : f.type === "enum" ? (f.values as unknown[]).includes(v) : f.type === "array" ? Array.isArray(v) : f.type === "object" ? typeof v === "object" && v !== null
      : f.type === "ref" ? (f.many ? Array.isArray(v) && v.every((x) => typeof x === "string") : typeof v === "string" || v === null) : true;
    if (!ok) throw new Error(`${name}: ${JSON.stringify(v)} does not fit ${JSON.stringify(f)}`);
  };
  const validate = (n: Node) => { for (const [name, f] of Object.entries(fieldsOf(n.kind))) checkField(name, f, n[name]); };
  const findQ = (kind: string, name: string) => chain(kind).find((k) => name in k.queries);
  const compiled = new Map<string, (s: object) => unknown>();
  const run = (expr: string, s: object) => { let f = compiled.get(expr); if (!f) { f = new Function("scope", `with (scope) { return (${expr}); }`) as (s: object) => unknown; compiled.set(expr, f); } return f(s); };
  const scope = (n: Node, params: Record<string, unknown> = {}, names: string[] = []): object => new Proxy({}, {
    has: (_t, k) => typeof k === "string" && (names.includes(k) || k in params || k === "id" || k === "ref" || k === "node" || k in fieldsOf(n.kind) || !!findQ(n.kind, k)),
    get: (_t, k) => {
      if (typeof k !== "string") return undefined;
      if (k in params || names.includes(k)) return params[k];
      if (k === "id") return n.id;
      if (k === "node") return n;
      if (k === "ref") return (field: string) => { const v = n[field]; return Array.isArray(v) ? v.map((id) => nodes.get(id)).filter(Boolean).map((x) => scope(x!)) : typeof v === "string" && nodes.get(v) ? scope(nodes.get(v)!) : undefined; };
      if (k in fieldsOf(n.kind)) return n[k];
      return query(n, k);
    },
  });
  const query = (n: Node, name: string): unknown => { const k = findQ(n.kind, name); if (!k) throw new Error(`MISSING: no computed value ${name}`); const q = k.queries[name]; return typeof q === "function" ? q(n as never) : run(q, scope(n)); };
  const exec = (n: Node, kind: Kind, name: string, args: Record<string, unknown>) => {
    const c = kind.commands[name];
    if (c.native) { c.native(n as never, args as never); return; }
    const names = (c.params ?? []).map((p) => p.replace(/\?$/, ""));
    for (const p of c.params ?? []) if (!p.endsWith("?") && args[p] === undefined) throw new Error(`${name}: missing argument ${p}`);
    for (const [expr, message] of c.require ?? []) if (!run(expr, scope(n, args, names))) throw new Error(message);
    if (c.base) { const ch = chain(n.kind), up = ch.slice(ch.indexOf(kind) + 1).find((k) => k.commands[name]); if (!up) throw new Error(`${name}: no parent command to run`); exec(n, up, name, args); }
    for (const [field, expr] of Object.entries(c.set ?? {})) { const v = run(expr, scope(n, args, names)); if (v === undefined) delete n[field]; else n[field] = JSON.parse(JSON.stringify(v)); }
  };
  const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  // deno-lint-ignore no-explicit-any
  const A = (f: (n: any, a: any) => void) => ({ native: f as never });
  // deno-lint-ignore no-explicit-any
  const seg = (n: any, v: number) => { const s = n.segments.find((x: any) => x.labelValue === v); if (!s) throw new RangeError(`no segment ${v}`); return s; };
  kinds.set("markup", { name: "markup",
    fields: { markupType: { type: "enum", values: ["fiducial", "line", "angle", "curve", "closedCurve", "plane", "roi"], default: "fiducial" }, controlPoints: { type: "array", default: [] }, locked: { type: "boolean", default: false }, visible: { type: "boolean", default: true } },
    commands: {
      addControlPoint: A((n, a) => { n.controlPoints.push(a.label === undefined ? { position: a.position } : { position: a.position, label: a.label }); }),
      setControlPoint: A((n, a) => { if (!n.controlPoints[a.index]) throw new RangeError("no such point"); n.controlPoints[a.index].position = a.position; }),
      removeControlPoint: A((n, a) => { n.controlPoints.splice(a.index, 1); }),
    },
    // deno-lint-ignore no-explicit-any
    queries: { length: (n: any) => { let s = 0; for (let i = 1; i < n.controlPoints.length; i++) s += dist(n.controlPoints[i].position, n.controlPoints[i - 1].position); return s; } } });
  kinds.set("segmentation", { name: "segmentation",
    fields: { segments: { type: "array", default: [] }, visible: { type: "boolean", default: true }, opacity: { type: "number", optional: true } },
    commands: { setSegmentVisible: A((n, a) => { seg(n, a.labelValue).visible = a.visible; }), renameSegment: A((n, a) => { seg(n, a.labelValue).name = a.name; }) }, queries: {} });
  const node = (id: string) => { const n = nodes.get(id); if (!n) throw new Error(`no node ${id}`); return n; };
  const alias: Record<string, string> = { Markup: "markup", Segmentation: "segmentation" };
  return {
    install(answer) {
      let doc: unknown; try { doc = JSON.parse(answer); } catch (e) { return [`not JSON: ${(e as Error).message}`]; }
      const errors: string[] = [];
      for (const k of (Array.isArray(doc) ? doc : [doc]) as Partial<Kind>[]) {
        if (!k || typeof k.name !== "string") { errors.push("a kind needs a name"); continue; }
        if (k.extends && !kinds.has(k.extends)) { errors.push(`${k.name}: extends "${k.extends}", which is not defined. Defined: ${[...kinds.keys()].join(", ")}`); continue; }
        for (const key of Object.keys(k)) if (!["name", "extends", "fields", "commands", "queries"].includes(key)) errors.push(`${k.name}: unknown key "${key}"`);
        const exprs = [...Object.values(k.queries ?? {}), ...Object.values(k.commands ?? {}).flatMap((c) => [...(c.require ?? []).map((r) => r[0]), ...Object.values(c.set ?? {})])];
        for (const e of exprs) { try { if (typeof e !== "string") throw new Error("not a string"); new Function(`return (${e});`); } catch (x) { errors.push(`${k.name}: expression ${JSON.stringify(e)}: ${(x as Error).message}`); } }
        for (const [cn, c] of Object.entries(k.commands ?? {})) for (const key of Object.keys(c)) if (!["params", "require", "base", "set"].includes(key)) errors.push(`${k.name}.${cn}: unknown key "${key}"`);
        kinds.set(k.name, { name: k.name, extends: k.extends, fields: k.fields ?? {}, commands: k.commands ?? {}, queries: k.queries ?? {} });
      }
      return errors;
    },
    create(kind, fields = {}) {
      kind = alias[kind] ?? kind;
      if (!kinds.has(kind)) throw new Error(`MISSING: no kind ${kind}`);
      const id = `${kind}-${nodes.size + 1}`, n: Node = { id, kind };
      for (const [name, f] of Object.entries(fieldsOf(kind))) { if (f.default !== undefined) n[name] = structuredClone(f.default); else if (f.type === "ref" && f.many) n[name] = []; }
      Object.assign(n, structuredClone(fields)); validate(n); nodes.set(id, n); return id;
    },
    cmd(id, name, args = {}) {
      const n = node(id), k = chain(n.kind).find((x) => x.commands[name]); if (!k) throw new Error(`MISSING: no command ${name}`);
      const before = structuredClone(n);
      try { exec(n, k, name, structuredClone(args)); validate(n); } catch (e) { for (const key of Object.keys(n)) delete n[key]; Object.assign(n, before); throw e; }
    },
    set(id, field, value) { const n = node(id), f = fieldsOf(n.kind)[field]; if (!f) throw new Error(`no field ${field}`); checkField(field, f, value); n[field] = value; },
    get(id, name) { const n = node(id); if (name in fieldsOf(n.kind)) return structuredClone(n[name]); const v = query(n, name); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
    raw: (id) => structuredClone(node(id)),
  };
}
