// Shape B: a node kind is an object of functions passed to defineKind (the style of
// SliceControlHooks and VizControl in the existing code).
import type { Adapter } from "./adapter.ts";

export const doc = () => `You define node kinds by calling defineKind(name, spec) with an object of field specs and functions. Your answer is JavaScript source text (no imports) that calls defineKind one or more times. It is evaluated as written; field values are validated when they are stored.

\`\`\`ts
declare function defineKind(name: string, spec: KindSpec): void;
interface KindSpec {
  /** A built-in kind ("markup", "segmentation") or one you defined earlier. */
  extends?: string;
  fields?: Record<string, FieldSpec>;
  /** Change the node. Throw an Error to refuse. \`args\` are the named arguments. */
  commands?: Record<string, (node: NodeData, args: Record<string, any>, ctx: Ctx) => void>;
  /** Compute a value from the node. */
  queries?: Record<string, (node: NodeData, ctx: Ctx) => unknown>;
}
type FieldSpec =
  | { type: "string" | "number" | "int" | "boolean"; default?: unknown; optional?: true }
  | { type: "enum"; values: string[]; default?: string; optional?: true }
  | { type: "array" | "object"; default?: unknown; optional?: true }
  | { type: "ref"; many?: true };          // a link to another node: stored as its id, or with many as a list of ids that starts empty
/** The node's stored data: its fields by name, plus id. */
type NodeData = Record<string, any> & { id: string };
interface Ctx {
  /** Run the parent kind's command of this name on this node. */
  base(name: string, args?: Record<string, any>): void;
  /** Evaluate a query (own or inherited) on this node. */
  query(name: string): any;
  scene: { get(id: string): NodeData | undefined; query(id: string, name: string): any };
}
\`\`\`

Built-in kinds:
- "markup": fields markupType ("fiducial" | "line" | "angle" | "curve" | "closedCurve" | "plane" | "roi", default "fiducial"), controlPoints (array of { position: [x, y, z], label? }, default []), locked (boolean, default false), visible (boolean, default true); commands addControlPoint({ position, label? }), setControlPoint({ index, position }), removeControlPoint({ index }); query length (summed distance along the control points, mm).
- "segmentation": fields segments (array of { labelValue: int, name: string, color?, visible? }, default []), visible (boolean, default true), opacity (number, optional); commands setSegmentVisible({ labelValue, visible }), renameSegment({ labelValue, name }).

Rules: a command changes only its own node; a kind's commands and queries override its parent's of the same name.`;

type Node = Record<string, unknown> & { id: string; kind: string };
// deno-lint-ignore no-explicit-any
type Fn = (...a: any[]) => any;
interface Kind { name: string; extends?: string; fields: Record<string, Record<string, unknown>>; commands: Record<string, Fn>; queries: Record<string, Fn> }

export function adapter(): Adapter {
  const kinds = new Map<string, Kind>(), nodes = new Map<string, Node>();
  const defineKind = (name: string, spec: Partial<Kind>) => {
    if (spec.extends && !kinds.has(spec.extends)) throw new Error(`defineKind("${name}"): extends "${spec.extends}", which is not defined. Defined: ${[...kinds.keys()].join(", ")}`);
    kinds.set(name, { name, extends: spec.extends, fields: spec.fields ?? {}, commands: spec.commands ?? {}, queries: spec.queries ?? {} });
  };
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
  const find = (kind: string, table: "commands" | "queries", name: string, after?: Kind) => { const c = chain(kind); return c.slice(after ? c.indexOf(after) + 1 : 0).find((k) => k[table][name]); };
  const ctxFor = (n: Node, at: Kind) => ({
    base: (name: string, args: Record<string, unknown> = {}) => { const k = find(n.kind, "commands", name, at); if (!k) throw new Error(`no base command ${name}`); k.commands[name](n, args, ctxFor(n, k)); },
    query: (name: string) => query(n, name),
    scene: { get: (id: string) => nodes.get(id), query: (id: string, name: string) => query(nodes.get(id)!, name) },
  });
  const query = (n: Node, name: string): unknown => { const k = find(n.kind, "queries", name); if (!k) throw new Error(`MISSING: no query ${name}`); return k.queries[name](n, ctxFor(n, k)); };
  const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const seg = (n: Node, v: number) => { const s = (n.segments as { labelValue: number }[]).find((x) => x.labelValue === v); if (!s) throw new RangeError(`no segment ${v}`); return s as Record<string, unknown>; };
  defineKind("markup", {
    fields: { markupType: { type: "enum", values: ["fiducial", "line", "angle", "curve", "closedCurve", "plane", "roi"], default: "fiducial" }, controlPoints: { type: "array", default: [] }, locked: { type: "boolean", default: false }, visible: { type: "boolean", default: true } },
    commands: {
      addControlPoint: (n, a) => { n.controlPoints.push(a.label === undefined ? { position: a.position } : { position: a.position, label: a.label }); },
      setControlPoint: (n, a) => { if (!n.controlPoints[a.index]) throw new RangeError("no such point"); n.controlPoints[a.index].position = a.position; },
      removeControlPoint: (n, a) => { n.controlPoints.splice(a.index, 1); },
    },
    queries: { length: (n) => { let s = 0; for (let i = 1; i < n.controlPoints.length; i++) s += dist(n.controlPoints[i].position, n.controlPoints[i - 1].position); return s; } },
  });
  defineKind("segmentation", {
    fields: { segments: { type: "array", default: [] }, visible: { type: "boolean", default: true }, opacity: { type: "number", optional: true } },
    commands: { setSegmentVisible: (n, a) => { seg(n, a.labelValue).visible = a.visible; }, renameSegment: (n, a) => { seg(n, a.labelValue).name = a.name; } },
  });
  const node = (id: string) => { const n = nodes.get(id); if (!n) throw new Error(`no node ${id}`); return n; };
  const alias: Record<string, string> = { Markup: "markup", Segmentation: "segmentation" };
  return {
    install(answer) { try { new Function("defineKind", answer)(defineKind); return []; } catch (e) { return [String((e as Error).stack ?? e).split("\n").slice(0, 3).join(" ")]; } },
    create(kind, fields = {}) {
      kind = alias[kind] ?? kind;
      if (!kinds.has(kind)) throw new Error(`MISSING: no kind ${kind}`);
      const id = `${kind}-${nodes.size + 1}`, n: Node = { id, kind };
      for (const [name, f] of Object.entries(fieldsOf(kind))) { if (f.default !== undefined) n[name] = structuredClone(f.default); else if (f.type === "ref" && f.many) n[name] = []; }
      Object.assign(n, structuredClone(fields)); validate(n); nodes.set(id, n); return id;
    },
    cmd(id, name, args = {}) {
      const n = node(id), k = find(n.kind, "commands", name); if (!k) throw new Error(`MISSING: no command ${name}`);
      const before = structuredClone(n);
      try { k.commands[name](n, structuredClone(args), ctxFor(n, k)); validate(n); } catch (e) { for (const key of Object.keys(n)) delete n[key]; Object.assign(n, before); throw e; }
    },
    set(id, field, value) { const n = node(id), f = fieldsOf(n.kind)[field]; if (!f) throw new Error(`no field ${field}`); checkField(field, f, value); n[field] = value; },
    get(id, name) { const n = node(id); if (name in fieldsOf(n.kind)) return structuredClone(n[name]); const v = query(n, name); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
    raw: (id) => structuredClone(node(id)),
  };
}
