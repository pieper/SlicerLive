// Node types as first-class objects in the running program.
//
// A type is defined from TypeScript source text at run time: the compiler (loaded as a library)
// checks it against everything already defined, reflect.ts turns its declarations into
// descriptions, and the class is installed. Nothing here needs a build step.
//
//   const types = new TypeRegistry(ts, libs, prelude);
//   types.define(source);                       // check, describe, install
//   const scene = types.attach(liveScene);      // typed access to a LiveScene
//   const lesion = scene.create(types.class("LnqLesion"), { name: "L1" });
//   lesion.addControlPoint([0, 0, 0]);          // a cmd op; the body runs in the op applier
//   lesion.status = "accepted";                 // a patch op
//
// How the pieces relate:
//   - A node class is a real JavaScript class, made once per name and never replaced, so a
//     handle made before a redefinition is still an instance after it.
//   - Its instances are handles (scene, id). All data is in the scene's node, so "the instances
//     of a class" are the nodes of that type, whichever program made them.
//   - Redefining a class replaces its methods on the prototype, which every existing handle
//     sees at once (incr Tcl's `body`). If the fields changed, the type gets a new version and
//     the nodes already in attached scenes are checked against it.
//   - Checked code is trusted. Values are validated where they enter: a field assigned or a
//     command called from outside, a node created, an op received from a peer. A method body
//     that passed the checker runs with no checks; one installed unchecked has its node
//     validated after every command, and rolled back if it broke it.
import type ts from "npm:typescript@5.6.3";
import type TS from "npm:typescript@5.6.3";
import { type Op, registerCmd } from "../render/liveops.ts";
import { type ClassModel, modelOfProgram } from "../explorer/classmodel.ts";
import type { LiveClass, LiveModel } from "../explorer/probe.ts";
import { type AliasDesc, type Diagnostic, type FieldDesc, type MethodDesc, type RecordDesc, reflectUnit, type TypeDesc, type UnitDesc } from "./reflect.ts";
import { type Check, compileFields, compileShape, type Issue, type Named, tableField, type TableField } from "./validate.ts";

export type { Diagnostic, FieldDesc, Issue, MethodDesc, RecordDesc, TypeDesc };

type Raw = { id: string; type: string; subtype?: string; name?: string; refs?: Record<string, string[]>; [k: string]: unknown };
interface ChangeLike { id: string; type?: string; kind: "upsert" | "remove" | "reset"; origin: string; node?: unknown; op?: Op }
/** What the registry needs of a scene. render/livescene.ts LiveScene is one. */
export interface SceneLike {
  nodes: Map<string, unknown>;
  write(op: Op): void;
  applyRemote?(op: Op): void;
  subscribe(cb: (c: ChangeLike) => void): () => void;
}

/** A value did not fit its declared type, or a node was used after it was deleted. */
export class SceneTypeError extends Error {
  constructor(message: string, readonly issues: Issue[] = []) {
    super(issues.length ? `${message}\n${issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")}` : message);
    this.name = "SceneTypeError";
  }
}

const S = Symbol("scene"), I = Symbol("id");
const plain = <T>(v: T): T => v === null || typeof v !== "object" ? v : JSON.parse(JSON.stringify(v));
const now = () => performance.now();

// Data read outside a command is a read-only view: changing the scene's arrays and objects in
// place would bypass the op stream, so no peer, recorder or view would hear of it.
const views = new WeakMap<object, object>();
function readOnly<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  let p = views.get(v);
  if (!p) {
    const no = (): never => { throw new SceneTypeError("Scene data is read-only here. Assign the field a whole new value (node.field = [...node.field, x]) or call a command; both go to every peer."); };
    p = new Proxy(v, { get: (t, k) => readOnly(Reflect.get(t, k)), set: no, deleteProperty: no, defineProperty: no });
    views.set(v, p);
  }
  return p as T;
}

function raw(h: SceneNode): Raw {
  const n = h[S].scene.nodes.get(h[I]) as Raw | undefined;
  if (!n) throw new SceneTypeError(`Node ${h[I]} has been deleted. Check node.exists, or use scene.observe to hear of removals.`);
  return n;
}

/** The root node class. A handle: it holds the scene and an id, and no data. */
export class SceneNode {
  declare [S]: TypedScene;
  declare [I]: string;
  constructor(scene: TypedScene, id: string) {
    Object.defineProperty(this, S, { value: scene });
    Object.defineProperty(this, I, { value: id });
  }
  get id(): string { return this[I]; }
  get scene(): TypedScene { return this[S]; }
  get exists(): boolean { return this[S].scene.nodes.has(this[I]); }
  get type(): string { return raw(this).type; }
  get subtype(): string | undefined { return raw(this).subtype; }
  get name(): string | undefined { return raw(this).name; }
  set name(v: string | undefined) {
    if (v !== undefined && typeof v !== "string") throw new SceneTypeError(`${this[I]}.name: expected a string`);
    if (this[S].applying === this[I]) raw(this).name = v; else { raw(this); this[S].scene.write({ op: "patch", id: this[I], path: "#/name", value: v }); }
  }
  delete(): void { this[S].scene.write({ op: "del", id: this[I] }); }
  observe(changed: (node: this) => void): () => void {
    return this[S].scene.subscribe((c) => { if (c.id === this[I] || c.kind === "reset") changed(this); });
  }
  toJSON(): Record<string, unknown> { return plain(raw(this)); }
}

/** A node type: its description, its class, and the checks generated from it. */
export class NodeType {
  desc!: TypeDesc;
  parent?: NodeType;
  /** Raised when the fields change; method changes leave it alone. */
  version = 1;
  /** Did the unit that defines it pass the type checker? */
  checked = true;
  /** Command bodies as written, by name. The prototype holds wrappers that find them here. */
  bodies: Record<string, (...a: unknown[]) => void> = {};
  installed: string[] = [];
  statics: string[] = [];
  private validator?: Check; private epoch = -1;
  constructor(readonly registry: TypeRegistry, readonly name: string, readonly cls: typeof SceneNode) {}

  /** This type and its ancestors, nearest first. */
  chain(): NodeType[] { const out: NodeType[] = []; for (let t: NodeType | undefined = this; t; t = t.parent) out.push(t); return out; }
  isA(other: NodeType): boolean { for (let t: NodeType | undefined = this; t; t = t.parent) if (t === other) return true; return false; }
  /** The `type` a node of this class carries: the nearest `static type`, else the root class's name. */
  get wireType(): string { const c = this.chain(); const own = c.find((t) => t.desc.ownType); return own?.desc.ownType ?? lowerFirst(c[c.length - 1].name); }
  /** Set when this class shares its parent's wire type. */
  get subtype(): string | undefined { return this.desc.ownType || !this.parent ? undefined : this.name; }
  /** Every field, inherited ones first. */
  allFields(): Record<string, FieldDesc> { const out: Record<string, FieldDesc> = {}; for (const t of this.chain().reverse()) Object.assign(out, t.desc.fields); return out; }
  /** The implementation a call resolves to: the most derived class that defines it. */
  method(name: string): { type: NodeType; desc: MethodDesc } | undefined { for (const t of this.chain()) { const d = t.desc.methods[name]; if (d) return { type: t, desc: d }; } }
  /** What is wrong with `node` as an instance of this type. Empty when it fits. */
  check(node: unknown, path = "#"): Issue[] {
    if (this.epoch !== this.registry.epoch) { this.validator = compileFields(this.allFields(), this.registry.named); this.epoch = this.registry.epoch; }
    const issues: Issue[] = []; this.validator!(node, path, issues); return issues;
  }
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export interface DefineOptions {
  /** The unit this source replaces or creates. Defaults to the first class or interface in it. */
  unit?: string;
  /** false installs the code even if the type checker objects. Its commands are then validated
   *  as they run. Syntax errors and declarations outside the subset are always refused. */
  check?: boolean;
  /** "core" for what ships with the platform; anything else is shown as made at run time. */
  layer?: string;
}
export interface DefineResult {
  ok: boolean; unit: string;
  diagnostics: Diagnostic[];
  /** What happened to each class: new, methods replaced, or fields changed (a new version). */
  defined: { name: string; change: "new" | "methods" | "fields"; version: number }[];
  /** Nodes in attached scenes that no longer fit a type whose fields changed. */
  invalid: { id: string; issues: Issue[] }[];
  ms: { check: number; install: number; total: number };
}
interface Unit { source: string; layer: string; desc: UnitDesc; checked: boolean }

const REGISTRIES = new Set<TypeRegistry>();
const hooked = new Set<string>();
/** Route a cmd name to whichever registry's scene holds the node. */
function hook(cmd: string) {
  if (hooked.has(cmd)) return; hooked.add(cmd);
  registerCmd(cmd, (node, args) => {
    for (const r of REGISTRIES) { const s = r.sceneOf(node); if (s) return r.applyCmd(s, node as unknown as Raw, cmd, args); }
    if (cmd === "setControlPoint") { // a scene no registry is attached to keeps liveops' own behaviour
      const cps = node.controlPoints as { position: number[] }[] | undefined, i = Number(args.index ?? 0), pos = args.position as number[] | undefined;
      if (!cps?.[i] || !Array.isArray(pos)) return false;
      cps[i].position = [Number(pos[0]), Number(pos[1]), Number(pos[2])]; return true;
    }
    return false;
  });
}

export class TypeRegistry {
  readonly types = new Map<string, NodeType>();
  readonly records = new Map<string, RecordDesc>();
  readonly aliases = new Map<string, AliasDesc>();
  readonly units = new Map<string, Unit>();
  /** Checks for named records and aliases, looked up by generated validators when they run. */
  readonly named: Named = {};
  /** Raised by every definition, so cached validators are rebuilt. */
  epoch = 0;
  /** Validate the node after every command, even in checked code. For tests and debugging. */
  paranoid = false;
  private scenes = new Set<TypedScene>();
  private byWire = new Map<string, NodeType>();
  private byClass = new WeakMap<object, NodeType>();
  private files = new Map<string, { text: string; v: number; sf?: ts.SourceFile; sfv?: number }>();
  private program?: ts.Program;
  private host: ts.CompilerHost;
  private options: ts.CompilerOptions;
  private provided: Record<string, unknown> = {};

  constructor(private ts: typeof TS, libs: Record<string, string>, prelude: string) {
    for (const [name, text] of Object.entries(libs)) this.files.set(`/lib/${name}`, { text, v: 1 });
    this.files.set("/prelude.d.ts", { text: prelude, v: 1 });
    this.options = {
      target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts"], strict: true, noImplicitOverride: true,
      // fields are accessors onto the scene, so "assigned in the constructor" does not apply; reflect.ts asks for defaults
      strictPropertyInitialization: false,
      noEmit: true, skipLibCheck: true, types: [],
    };
    const files = this.files;
    this.host = {
      getSourceFile: (name, version) => {
        const f = files.get(name); if (!f) return undefined;
        if (!f.sf || f.sfv !== f.v) { f.sf = ts.createSourceFile(name, f.text, version, true); f.sfv = f.v; }
        return f.sf;
      },
      getDefaultLibFileName: () => "/lib/lib.es2022.d.ts", getDefaultLibLocation: () => "/lib",
      writeFile: () => {}, getCurrentDirectory: () => "/", getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
      fileExists: (f) => files.has(f), readFile: (f) => files.get(f)?.text,
    };
    const pre = reflectUnit(ts, ts.createSourceFile("/prelude.d.ts", prelude, ts.ScriptTarget.ES2022, true), "prelude");
    for (const r of pre.records) this.records.set(r.name, r);
    for (const a of pre.aliases) this.aliases.set(a.name, a);
    this.units.set("prelude", { source: prelude, layer: "core", desc: pre, checked: true });
    this.relink();
    REGISTRIES.add(this);
  }

  /** Stop routing commands to this registry. */
  dispose(): void { REGISTRIES.delete(this); }

  // ── looking types up ────────────────────────────────────────────────────────

  /** The class for a type name, to pass to scene.create and scene.all. */
  class<T extends SceneNode = SceneNode>(name: string): new (scene: TypedScene, id: string) => T {
    const t = this.types.get(name); if (!t) throw new SceneTypeError(`No node type named ${name}. Defined: ${[...this.types.keys()].join(", ") || "none"}.`);
    return t.cls as unknown as new (scene: TypedScene, id: string) => T;
  }
  /** The type object for a name or a class. */
  type(of: string | object): NodeType {
    const t = typeof of === "string" ? this.types.get(of) : this.byClass.get(of);
    if (!t) throw new SceneTypeError(`Not a node type: ${typeof of === "string" ? of : (of as { name?: string }).name ?? String(of)}. Defined: ${[...this.types.keys()].join(", ") || "none"}.`);
    return t;
  }
  /** The type of a stored node: its subtype if this program knows it, else its wire type. */
  typeOf(node: unknown): NodeType | undefined {
    const n = node as Raw | undefined; if (!n) return undefined;
    if (typeof n.subtype === "string") { const t = this.types.get(n.subtype); if (t && t.wireType === n.type) return t; }
    return this.byWire.get(n.type);
  }
  sceneOf(node: { id: string }): TypedScene | undefined { for (const s of this.scenes) if (s.scene.nodes.get(node.id) === node) return s; }

  /** Make a value available to definitions under a global name, with its declaration. */
  provide(name: string, value: unknown, declaration: string): void {
    this.provided[name] = value;
    this.files.set(`/provided/${name}.d.ts`, { text: declaration, v: (this.files.get(`/provided/${name}.d.ts`)?.v ?? 0) + 1 });
  }

  // ── defining ────────────────────────────────────────────────────────────────

  private unitPath = (unit: string) => `/units/${unit}.ts`;
  private build(): ts.Program {
    const roots = [...this.files.keys()].filter((f) => !f.startsWith("/lib/"));
    return this.program = this.ts.createProgram({ rootNames: roots, options: this.options, host: this.host, oldProgram: this.program });
  }
  private diag(d: ts.Diagnostic): Diagnostic {
    const p = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
    return { unit: d.file?.fileName.replace(/^\/units\/|\.ts$/g, "") ?? "", line: p.line + 1, col: p.character + 1, message: this.ts.flattenDiagnosticMessageText(d.messageText, "\n"), code: d.code };
  }

  /** Check a unit of source and install what it declares. Defining a unit again replaces it. */
  define(source: string, opts: DefineOptions = {}): DefineResult {
    const ts = this.ts, t0 = now();
    const first = (kind: string) => source.match(new RegExp(`^\\s*(?:abstract\\s+)?${kind}\\s+([A-Za-z_$][\\w$]*)`, "m"))?.[1];
    const unit = opts.unit ?? first("class") ?? first("interface") ?? first("type") ?? `unit${this.units.size}`;
    const path = this.unitPath(unit), prev = this.files.get(path);
    const fail = (diagnostics: Diagnostic[]): DefineResult => {
      if (prev) this.files.set(path, { text: prev.text, v: prev.v + 2 }); else this.files.delete(path);
      return { ok: false, unit, diagnostics, defined: [], invalid: [], ms: { check: now() - t0, install: 0, total: now() - t0 } };
    };
    this.files.set(path, { text: source, v: (prev?.v ?? 0) + 1 });
    const program = this.build(), sf = program.getSourceFile(path)!;
    const syntax = program.getSyntacticDiagnostics(sf).map((d) => this.diag(d));
    if (syntax.length) return fail(syntax);
    const desc = reflectUnit(ts, sf, unit, program.getTypeChecker());
    const errors = [...desc.diagnostics];
    for (const d of [...desc.types, ...desc.records, ...desc.aliases]) {
      const other = (this.types.get(d.name)?.desc ?? this.records.get(d.name) ?? this.aliases.get(d.name));
      if (other && other.unit !== unit) errors.push({ unit, line: (d as TypeDesc).line ?? 1, col: 1, message: `${d.name} is already defined in unit "${other.unit}". To change it, define that unit again (unit: "${other.unit}"), or use replaceMember.` });
    }
    const local = new Set(desc.types.map((t) => t.name));
    for (const t of desc.types) if (t.extends !== "SceneNode" && !local.has(t.extends) && !this.types.has(t.extends)) errors.push({ unit, line: t.line, col: 1, message: `${t.name} extends ${t.extends}, which is not a defined node class. Defined: ${[...this.types.keys()].join(", ") || "none"}.` });
    if (errors.length) return fail(errors);
    const semantic: Diagnostic[] = [];
    for (const f of program.getSourceFiles()) {
      if (!f.fileName.startsWith("/units/")) continue;
      // a unit that was installed unchecked is known to have errors; they are not this unit's
      if (f !== sf && this.units.get(f.fileName.replace(/^\/units\/|\.ts$/g, ""))?.checked === false) continue;
      for (const d of program.getSemanticDiagnostics(f)) if (d.category === ts.DiagnosticCategory.Error) semantic.push(this.diag(d));
    }
    if (semantic.length && opts.check !== false) return fail(semantic);
    const tChecked = now();

    // compile: types erased, fields dropped (they become accessors), each class an expression so
    // that its own name inside the bodies means the installed class
    const strip: ts.TransformerFactory<ts.SourceFile> = (ctx) => (file) => {
      const f = ctx.factory, out: ts.Statement[] = [];
      for (const st of file.statements) {
        if (ts.isClassDeclaration(st) && st.name) {
          const members = st.members.filter((m) => !(ts.isPropertyDeclaration(m) && !ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword)));
          out.push(f.createExpressionStatement(f.createAssignment(f.createPropertyAccessExpression(f.createIdentifier("__c"), st.name.text), f.createClassExpression(undefined, undefined, undefined, st.heritageClauses, members))));
        } else out.push(st);
      }
      return f.updateSourceFile(file, out);
    };
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, useDefineForClassFields: true }, transformers: { before: [strip] }, fileName: `${unit}.ts` }).outputText;

    // descriptions first, so classes can refer to each other, then the code
    const old = this.units.get(unit);
    for (const r of old?.desc.records ?? []) this.records.delete(r.name);
    for (const a of old?.desc.aliases ?? []) this.aliases.delete(a.name);
    for (const r of desc.records) this.records.set(r.name, r);
    for (const a of desc.aliases) this.aliases.set(a.name, a);
    for (const t of old?.desc.types ?? []) if (!local.has(t.name)) this.types.delete(t.name);
    const ordered: TypeDesc[] = [], place = (t: TypeDesc) => { if (ordered.includes(t)) return; const p = desc.types.find((x) => x.name === t.extends); if (p) place(p); ordered.push(t); };
    desc.types.forEach(place);
    const defined: DefineResult["defined"] = [], reshaped: NodeType[] = [];
    const sig = (t: TypeDesc) => JSON.stringify([t.extends, t.ownType, Object.entries(t.fields).map(([k, f]) => [k, f.shape, f.optional, f.nullable, f.default])]);
    for (const td of ordered) {
      const parent = td.extends === "SceneNode" ? undefined : this.types.get(td.extends)!, base = parent?.cls ?? SceneNode;
      let nt = this.types.get(td.name), change: "new" | "methods" | "fields" = "new";
      if (!nt) {
        const cls = { [td.name]: class extends base {} }[td.name];
        nt = new NodeType(this, td.name, cls); this.types.set(td.name, nt); this.byClass.set(cls, nt);
      } else {
        change = sig(nt.desc) === sig(td) ? "methods" : "fields";
        if (nt.parent !== parent) { Object.setPrototypeOf(nt.cls.prototype, base.prototype); Object.setPrototypeOf(nt.cls, base); }
        if (change === "fields") { nt.version++; reshaped.push(nt); }
      }
      nt.parent = parent; nt.desc = td; nt.checked = !semantic.some((d) => d.unit === unit);
      defined.push({ name: td.name, change, version: nt.version });
    }
    this.units.set(unit, { source, layer: opts.layer ?? "runtime", desc, checked: !semantic.some((d) => d.unit === unit) });
    this.relink();

    const scope: Record<string, unknown> = { ...this.provided, SceneNode };
    for (const t of this.types.values()) scope[t.name] = t.cls;
    const names = Object.keys(scope), compiled: Record<string, typeof SceneNode> = {};
    new Function("__c", ...names, `"use strict";\n${js}\n//# sourceURL=sl-types/${unit}.js`)(compiled, ...names.map((n) => scope[n]));
    for (const td of ordered) this.install(this.types.get(td.name)!, compiled[td.name]);

    const invalid: DefineResult["invalid"] = [];
    if (reshaped.length) for (const s of this.scenes) for (const n of s.scene.nodes.values()) {
      const t = this.typeOf(n); if (!t || !reshaped.some((r) => t.isA(r))) continue;
      const issues = t.check(n); if (issues.length) invalid.push({ id: (n as Raw).id, issues });
    }
    if ((opts.layer ?? "runtime") !== "core") for (const s of this.scenes) if (s.opts.share) s.publish(unit, source);
    const t1 = now();
    return { ok: true, unit, diagnostics: semantic, defined, invalid, ms: { check: tChecked - t0, install: t1 - tChecked, total: t1 - t0 } };
  }

  /** Replace one member of a class, or add it, leaving the rest of its unit as written. `source`
   *  is the member as it would appear in the class body. Existing nodes use it from the next call. */
  replaceMember(typeName: string, source: string, opts: { check?: boolean } = {}): DefineResult {
    const ts = this.ts, nt = this.type(typeName), unit = this.units.get(nt.desc.unit)!;
    const probe = ts.createSourceFile("m.ts", `class X {\n${source}\n}`, ts.ScriptTarget.ES2022, true);
    const member = (probe.statements[0] as ts.ClassDeclaration).members[0];
    const name = member?.name?.getText(probe);
    if (!name) return { ok: false, unit: nt.desc.unit, diagnostics: [{ unit: nt.desc.unit, line: 1, col: 1, message: "Give one member as it would appear in the class body: a field, a method or a getter." }], defined: [], invalid: [], ms: { check: 0, install: 0, total: 0 } };
    const sf = ts.createSourceFile("u.ts", unit.source, ts.ScriptTarget.ES2022, true);
    const cls = sf.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === typeName)!;
    const same = cls.members.filter((m) => m.name?.getText(sf) === name && member.kind === m.kind);
    const hasDoc = /^\s*\/\*\*/.test(source);
    const [from, to] = same.length ? [same[0].getStart(sf, hasDoc), same[same.length - 1].getEnd()] : [cls.getEnd() - 1, cls.getEnd() - 1];
    const text = unit.source.slice(0, from) + (same.length ? source.trim() : `\n  ${source.trim()}\n`) + unit.source.slice(to);
    return this.define(text, { unit: nt.desc.unit, layer: unit.layer, check: opts.check });
  }

  private relink(): void {
    this.epoch++;
    this.byWire.clear();
    for (const t of this.types.values()) if (!t.subtype) this.byWire.set(t.wireType, t);
    for (const k of Object.keys(this.named)) delete this.named[k];
    const recordFields = (r: RecordDesc, seen = new Set<string>()): Record<string, FieldDesc> => {
      const out: Record<string, FieldDesc> = {};
      for (const e of r.extends) { const p = this.records.get(e); if (p && !seen.has(e)) { seen.add(e); Object.assign(out, recordFields(p, seen)); } }
      return Object.assign(out, r.fields);
    };
    this.recordFields = recordFields;
    for (const r of this.records.values()) { let c: Check | undefined; this.named[r.name] = (v, p, e) => (c ??= compileFields(recordFields(r), this.named))(v, p, e); }
    for (const a of this.aliases.values()) { let c: Check | undefined; this.named[a.name] = (v, p, e) => (c ??= compileShape(a.shape, this.named))(v, p, e); }
  }
  /** Every field of a record, inherited ones first. */
  recordFields: (r: RecordDesc) => Record<string, FieldDesc> = (r) => r.fields;

  /** Put a compiled class's members on the standing class, and its fields as accessors. */
  private install(nt: NodeType, compiled: typeof SceneNode): void {
    const P = nt.cls.prototype as unknown as Record<string, unknown>, C = nt.cls as unknown as Record<string, unknown>, td = nt.desc;
    for (const k of nt.installed) delete P[k];
    for (const k of nt.statics) delete C[k];
    nt.installed = []; nt.statics = []; nt.bodies = {};
    for (const k of Object.getOwnPropertyNames(compiled.prototype)) {
      if (k === "constructor") continue;
      const d = Object.getOwnPropertyDescriptor(compiled.prototype, k)!, md = td.methods[k];
      if (md?.kind === "command" && typeof d.value === "function") {
        nt.bodies[k] = d.value; hook(k);
        Object.defineProperty(P, k, { value: commandWrapper(nt, md), writable: true, configurable: true });
      } else Object.defineProperty(P, k, { ...d, configurable: true });
      nt.installed.push(k);
    }
    for (const [name, f] of Object.entries(td.fields)) { Object.defineProperty(P, name, accessor(this, name, f)); nt.installed.push(name); }
    for (const k of Object.getOwnPropertyNames(compiled)) {
      if (k === "length" || k === "name" || k === "prototype") continue;
      Object.defineProperty(C, k, { ...Object.getOwnPropertyDescriptor(compiled, k)!, configurable: true }); nt.statics.push(k);
    }
  }

  // ── running commands ────────────────────────────────────────────────────────

  /** What is wrong with a command's arguments, as they appear in an op. */
  checkArgs(md: MethodDesc, args: Record<string, unknown>): Issue[] {
    const issues: Issue[] = [];
    for (const p of md.params) {
      const v = args[p.name], path = `#/args/${p.name}`;
      if (v === undefined || v === null) { if (!p.optional && !(p.shape.k === "ref")) issues.push({ path, message: "missing" }); continue; }
      if (p.shape.k === "ref") { if (typeof v !== "string") issues.push({ path, message: "expected a node id" }); continue; }
      compileShapeCached(p.shape, this.named)(v, path, issues);
    }
    return issues;
  }

  /** The op applier's entry: run command `cmd` on `node`. Returns false if this is not one of ours. */
  applyCmd(s: TypedScene, node: Raw, cmd: string, args: Record<string, unknown>): boolean {
    const nt = this.typeOf(node), m = nt?.method(cmd);
    if (!nt || !m || m.desc.kind !== "command") return false;
    const h = s.get(node.id) as unknown as Record<string, (...a: unknown[]) => void>;
    const a = plain(args);
    const positional = m.desc.params.map((p) => p.shape.k === "ref" && typeof a[p.name] === "string" ? s.get(a[p.name] as string) : a[p.name]);
    const guard = this.paranoid || nt.chain().some((t) => !t.checked), before = guard ? plain(node) : null;
    const restore = () => { if (!before) return; for (const k of Object.keys(node)) delete node[k]; Object.assign(node, before); };
    const outer = s.applying; s.applying = node.id;
    try { h[cmd](...positional); } catch (e) { restore(); throw e; } finally { s.applying = outer; }
    if (guard) { const issues = nt.check(node); if (issues.length) { restore(); throw new SceneTypeError(`${nt.name}.${cmd} left ${node.id} in a state that does not fit its type, so the change was undone.`, issues); } }
    return true;
  }

  // ── scenes ──────────────────────────────────────────────────────────────────

  /** Typed access to a scene. With `share`, units defined at run time are written into the scene
   *  as `typeDefinition` nodes, so the scene, its recording and its peers carry the code that
   *  its cmd ops run. With `adopt`, definitions arriving in the scene are defined here: that
   *  runs code from whoever wrote the node, so it is off unless asked for. */
  attach(scene: SceneLike, opts: { share?: boolean; adopt?: boolean } = {}): TypedScene {
    const s = new TypedScene(this, scene, opts); this.scenes.add(s);
    if (opts.share) for (const [unit, u] of this.units) if (u.layer !== "core") s.publish(unit, u.source);
    return s;
  }
  detach(s: TypedScene): void { this.scenes.delete(s); }

  // ── descriptions for others ─────────────────────────────────────────────────

  /** Everything defined, as plain JSON: the form other languages read. */
  export(): Record<string, unknown> {
    const cut = (fields: Record<string, FieldDesc>) => Object.fromEntries(Object.entries(fields).map(([k, f]) => { const { line: _l, ...rest } = f; return [k, rest]; }));
    return {
      format: "sl-types/0",
      aliases: Object.fromEntries([...this.aliases.values()].map((a) => [a.name, a.shape])),
      records: Object.fromEntries([...this.records.values()].map((r) => [r.name, { doc: r.doc, extends: r.extends, ...(r.tag ? { tag: r.tag } : {}), fields: cut(r.fields) }])),
      types: Object.fromEntries([...this.types.values()].map((t) => [t.name, {
        doc: t.desc.doc, extends: t.desc.extends, type: t.wireType, ...(t.subtype ? { subtype: t.subtype } : {}), version: t.version, unit: t.desc.unit,
        fields: cut(t.desc.fields),
        commands: Object.fromEntries(Object.values(t.desc.methods).filter((m) => m.kind === "command").map((m) => [m.name, { doc: m.doc, params: m.params, ...(m.override ? { override: true } : {}) }])),
        queries: Object.values(t.desc.methods).filter((m) => m.kind === "query" || m.kind === "getter").map((m) => m.name),
      }])),
    };
  }

  /** A type's own fields in the vocabulary of mrson/schema, to compare with the tables there. */
  table(typeName: string): Record<string, TableField> {
    const t = this.type(typeName), out: Record<string, TableField> = {};
    for (const [name, f] of Object.entries(t.desc.fields)) if (f.shape.k !== "ref") out[name] = tableField(f, (n) => this.records.get(n), (n) => this.aliases.get(n)?.shape, this.recordFields);
    return out;
  }

  /** The defined types as the class browser's model, read by the same code as the repository's. */
  classModel(): ClassModel {
    const program = this.program ?? this.build();
    const tracked = new Set([...this.files.keys()].filter((f) => !f.startsWith("/lib/")));
    const cm = modelOfProgram(this.ts, program, tracked, (sf) => sf.fileName.slice(1));
    for (const t of cm.types) { const u = this.units.get(t.file.replace(/^units\/|\.ts$/g, "")); if (u && u.layer !== "core" && t.kind === "class") t.dynamic = true; }
    return cm;
  }
  /** The source text behind a file name used in classModel(). */
  source(file: string): string | undefined { return this.files.get("/" + file)?.text; }

  /** Which declaration an op exercises: the method a cmd runs, or the field a patch sets. */
  explain(op: Op, scene: TypedScene): { type: string; member: string; kind: string; unit: string; line: number } | undefined {
    const node = op.op === "put" ? op.node : scene.scene.nodes.get(op.id), nt = this.typeOf(node);
    if (!nt) return undefined;
    if (op.op === "cmd") { const m = nt.method(op.cmd); return m && { type: m.type.name, member: op.cmd, kind: "command", unit: m.type.desc.unit, line: m.desc.line }; }
    if (op.op === "patch") {
      const keys = op.path.replace(/^#/, "").split("/").filter(Boolean), name = keys[0] === "refs" ? keys[1] : keys[0];
      for (const t of nt.chain()) { const f = t.desc.fields[name]; if (f) return { type: t.name, member: name, kind: "field", unit: t.desc.unit, line: f.line ?? t.desc.line }; }
      return undefined;
    }
    return { type: nt.name, member: "", kind: op.op, unit: nt.desc.unit, line: nt.desc.line };
  }
}

const shapeChecks = new WeakMap<object, Check>();
function compileShapeCached(shape: Parameters<typeof compileShape>[0], named: Named): Check {
  let c = shapeChecks.get(shape); if (!c) { c = compileShape(shape, named); shapeChecks.set(shape, c); } return c;
}

function commandWrapper(nt: NodeType, md: MethodDesc) {
  const name = md.name;
  return function (this: SceneNode, ...args: unknown[]): void {
    const s = this[S], id = this[I];
    if (s.applying === id) { nt.bodies[name].apply(this, args); return; }
    if (s.applying !== null) throw new SceneTypeError(`${nt.name}.${name}: a command changes only its own node (${s.applying}), not ${id}. Change other nodes from a static method, or from the code that calls the command.`);
    raw(this);
    const a: Record<string, unknown> = {};
    md.params.forEach((p, i) => { const v = args[i]; if (v !== undefined) a[p.name] = v instanceof SceneNode ? v.id : plain(v); });
    const issues = nt.registry.checkArgs(md, a);
    if (issues.length) throw new SceneTypeError(`${nt.name}.${name}(${md.params.map((p) => p.name).join(", ")}) was called with arguments that do not fit.`, issues);
    s.scene.write({ op: "cmd", id, cmd: name, args: a });
  };
}

function accessor(registry: TypeRegistry, name: string, f: FieldDesc): PropertyDescriptor {
  const shape = f.shape;
  if (shape.k === "ref") {
    const many = !!shape.many;
    return {
      configurable: true, enumerable: true,
      get(this: SceneNode) { const s = this[S], hs = (raw(this).refs?.[name] ?? []).map((id) => s.get(id)).filter((h) => h !== undefined); return many ? hs : hs[0]; },
      set(this: SceneNode, v: unknown) {
        const list = many ? (v as unknown[] ?? []) : v === undefined || v === null ? [] : [v];
        const ids = list.map((x) => x instanceof SceneNode ? x.id : x);
        if (ids.some((x) => typeof x !== "string")) throw new SceneTypeError(`${this[I]}.${name}: expected ${many ? "a list of nodes" : "a node"}.`);
        const n = raw(this);
        if (this[S].applying === this[I]) (n.refs ??= {})[name] = ids as string[];
        else this[S].scene.write({ op: "patch", id: this[I], path: `#/refs/${name}`, value: ids });
      },
    };
  }
  const isObject = (v: unknown) => v !== null && typeof v === "object";
  return {
    configurable: true, enumerable: true,
    get(this: SceneNode) {
      const n = raw(this), inside = this[S].applying === this[I];
      let v = n[name];
      if (v === undefined) {
        if (f.default === undefined) return undefined;
        if (!isObject(f.default)) return f.default;
        v = plain(f.default);
        if (inside) n[name] = v; // a command is about to change it: it has to be the node's own
      }
      return inside || !isObject(v) ? v : readOnly(v);
    },
    set(this: SceneNode, v: unknown) {
      const n = raw(this);
      if (this[S].applying === this[I]) { if (v === undefined) delete n[name]; else n[name] = v; return; }
      const value = plain(v), issues: Issue[] = [], path = `#/${name}`;
      if (value === undefined) { if (!f.optional && f.default === undefined) issues.push({ path, message: "this field cannot be removed" }); }
      else if (value === null) { if (!f.nullable) issues.push({ path, message: "null is not allowed here" }); }
      else compileShapeCached(shape, registry.named)(value, path, issues);
      if (issues.length) throw new SceneTypeError(`${this[I]}.${name} was given a value that does not fit.`, issues);
      this[S].scene.write({ op: "patch", id: this[I], path, value });
    },
  };
}

export type SceneEvent = { kind: "added" | "changed"; id: string; node: SceneNode } | { kind: "removed"; id: string };

/** A scene seen through the registry's types. This is the `Scene` of the prelude. */
export class TypedScene {
  /** The id of the node whose command is running, or null. */
  applying: string | null = null;
  private handles = new Map<string, SceneNode>();
  private stop: () => void;
  /** Definitions that arrived in the scene and were refused, with why. */
  refused: { unit: string; diagnostics: Diagnostic[] }[] = [];
  constructor(readonly registry: TypeRegistry, readonly scene: SceneLike, readonly opts: { share?: boolean; adopt?: boolean } = {}) {
    this.stop = scene.subscribe((c) => {
      if (c.kind === "remove") this.handles.delete(c.id); else if (c.kind === "reset") this.handles.clear();
      else if (opts.adopt && c.type === "typeDefinition") this.adopt(c.node as Raw);
    });
    if (opts.adopt) for (const n of [...scene.nodes.values()]) if ((n as Raw).type === "typeDefinition") this.adopt(n as Raw);
  }
  /** Write a unit's source into the scene. */
  publish(unit: string, source: string): void {
    const id = `typeDefinition:${unit}`, have = this.scene.nodes.get(id) as Raw | undefined;
    if (have?.source !== source) this.scene.write({ op: "put", id, node: { type: "typeDefinition", id, name: unit, language: "typescript", source } as never });
  }
  private adopt(n: Raw): void {
    const unit = String(n.name), source = String(n.source);
    if (this.registry.units.get(unit)?.source === source) return;
    const r = this.registry.define(source, { unit });
    if (!r.ok) this.refused.push({ unit, diagnostics: r.diagnostics });
  }
  dispose(): void { this.stop(); this.registry.detach(this); }

  get(id: string): SceneNode | undefined {
    const n = this.scene.nodes.get(id); if (!n) return undefined;
    const cls = this.registry.typeOf(n)?.cls ?? SceneNode;
    let h = this.handles.get(id);
    if (!h || h.constructor !== cls) { h = new cls(this, id); this.handles.set(id, h); }
    return h;
  }

  all<T extends SceneNode>(type: (abstract new (...a: never[]) => T) | string): T[] {
    const want = this.registry.type(type), out: T[] = [];
    for (const n of this.scene.nodes.values()) if (this.registry.typeOf(n)?.isA(want)) out.push(this.get((n as Raw).id) as T);
    return out;
  }

  create<T extends SceneNode>(type: (abstract new (...a: never[]) => T) | string, fields: Record<string, unknown> = {}): T {
    if (this.applying !== null) throw new SceneTypeError("A command changes only its own node, so it cannot create others. Create nodes from a static method, or from the code that calls the command.");
    const nt = this.registry.type(type), all = nt.allFields();
    if (nt.desc.abstract) throw new SceneTypeError(`${nt.name} is abstract: create one of its subclasses.`);
    let id = fields.id as string | undefined;
    if (id === undefined) { const stem = nt.subtype ?? nt.wireType; for (let k = 1; this.scene.nodes.has(id = `${stem}-${k}`); k++); }
    else if (this.scene.nodes.has(id)) throw new SceneTypeError(`A node with id ${id} already exists.`);
    const node: Raw = { type: nt.wireType, id, ...(nt.subtype ? { subtype: nt.subtype } : {}) };
    for (const [k, f] of Object.entries(all)) if (f.default !== undefined && f.shape.k !== "ref") node[k] = plain(f.default);
    for (const [k, v] of Object.entries(fields)) {
      if (k === "id" || v === undefined) continue;
      const f = all[k];
      if (!f && k !== "name") throw new SceneTypeError(`${nt.name} has no field "${k}". Its fields: name, ${Object.keys(all).join(", ")}.`);
      if (f?.shape.k === "ref") (node.refs ??= {})[k] = (Array.isArray(v) ? v : [v]).map((x) => x instanceof SceneNode ? x.id : x as string);
      else node[k] = plain(v);
    }
    const issues = nt.check(node);
    if (issues.length) throw new SceneTypeError(`Cannot create ${nt.name}: the fields given do not fit.`, issues);
    this.scene.write({ op: "put", id, node: node as never });
    const stored = this.scene.nodes.get(id) as Raw; // the scene keeps a shallow copy: give it its own arrays
    for (const k of Object.keys(stored)) if (stored[k] !== null && typeof stored[k] === "object") stored[k] = plain(stored[k]);
    return this.get(id) as T;
  }

  /** What is wrong with an op from outside (a peer, a file, unchecked code). Empty if it fits. */
  vet(op: Op): Issue[] {
    const reg = this.registry;
    if (op.op === "put") { const nt = reg.typeOf(op.node); return nt ? nt.check({ ...op.node, id: op.id }) : []; }
    const node = this.scene.nodes.get(op.id) as Raw | undefined, nt = reg.typeOf(node);
    if (!node || !nt) return [];
    if (op.op === "cmd") {
      const m = nt.method(op.cmd);
      if (!m || m.desc.kind !== "command") return [{ path: "#/cmd", message: `${nt.name} has no command "${op.cmd}". Its commands: ${[...new Set(nt.chain().flatMap((t) => Object.values(t.desc.methods).filter((x) => x.kind === "command").map((x) => x.name)))].join(", ")}.` }];
      return reg.checkArgs(m.desc, op.args ?? {});
    }
    if (op.op === "patch") {
      const keys = op.path.replace(/^#/, "").split("/").filter(Boolean);
      if (keys[0] === "type" || keys[0] === "id") return [{ path: op.path, message: "a node's id and type cannot be changed" }];
      const copy = plain(node) as Record<string, unknown>;
      let cur: Record<string, unknown> = copy;
      for (let i = 0; i < keys.length - 1; i++) { const next = cur[keys[i]]; if (next === null || typeof next !== "object") cur[keys[i]] = /^\d+$/.test(keys[i + 1]) ? [] : {}; cur = cur[keys[i]] as Record<string, unknown>; }
      if (op.value === undefined) delete cur[keys[keys.length - 1]]; else cur[keys[keys.length - 1]] = op.value;
      const top = keys[0] === "refs" ? `#/refs/${keys[1]}` : `#/${keys[0]}`;
      return nt.check(copy).filter((i) => i.path === top || i.path.startsWith(top + "/"));
    }
    return [];
  }

  /** Apply an op that came from outside, if it fits the types. Returns the issues that stopped it. */
  receive(op: Op): Issue[] {
    const issues = this.vet(op);
    if (!issues.length) { if (this.scene.applyRemote) this.scene.applyRemote(op); else this.scene.write(op); }
    return issues;
  }

  /** Every node that does not fit its type. */
  check(): { id: string; type: string; issues: Issue[] }[] {
    const out: { id: string; type: string; issues: Issue[] }[] = [];
    for (const n of this.scene.nodes.values()) { const t = this.registry.typeOf(n); if (!t) continue; const issues = t.check(n); if (issues.length) out.push({ id: (n as Raw).id, type: t.name, issues }); }
    return out;
  }

  /** Hear of nodes of a class (subclasses included) being added, changed and removed. A list or a
   *  selector built on this stays right when the scene changes under it. */
  observe<T extends SceneNode>(type: (abstract new (...a: never[]) => T) | string, cb: (e: SceneEvent) => void): () => void {
    const want = this.registry.type(type), known = new Set<string>();
    for (const n of this.scene.nodes.values()) if (this.registry.typeOf(n)?.isA(want)) known.add((n as Raw).id);
    return this.scene.subscribe((c) => {
      if (c.kind === "reset") { for (const id of known) cb({ kind: "removed", id }); known.clear(); return; }
      const fits = c.kind === "upsert" && !!this.registry.typeOf(c.node)?.isA(want);
      if (fits) { const kind = known.has(c.id) ? "changed" : "added"; known.add(c.id); cb({ kind, id: c.id, node: this.get(c.id)! }); }
      else if (known.delete(c.id)) cb({ kind: "removed", id: c.id });
    });
  }

  /** The scene's nodes grouped by class, in the form the class browser shows running programs. */
  live(title = "This scene"): LiveModel {
    const reg = this.registry, counts = new Map<NodeType, number>(), links = new Map<string, { from: string; key: string; to: string; n: number }>();
    for (const n of this.scene.nodes.values()) {
      const t = reg.typeOf(n); if (!t) continue;
      counts.set(t, (counts.get(t) ?? 0) + 1);
      for (const [key, ids] of Object.entries((n as Raw).refs ?? {})) for (const id of ids) {
        const to = reg.typeOf(this.scene.nodes.get(id)); if (!to) continue;
        const k = `${t.name}|${key}|${to.name}`, e = links.get(k); if (e) e.n++; else links.set(k, { from: t.name, key, to: to.name, n: 1 });
      }
    }
    const classes: LiveClass[] = [...reg.types.values()].map((t) => ({
      name: t.name, count: counts.get(t) ?? 0,
      chain: [...t.chain().map((x) => ({ name: x.name, own: [...Object.keys(x.desc.fields), ...Object.keys(x.desc.methods)].sort() })), { name: "SceneNode", own: ["delete", "exists", "id", "name", "observe", "scene", "subtype", "toJSON", "type"] }],
      overridden: [], overrides: 0,
      refs: [...links.values()].filter((l) => l.from === t.name).map(({ key, to, n }) => ({ key, to, n })),
      heldBy: [...links.values()].filter((l) => l.to === t.name).map(({ key, from, n }) => ({ key, from, n })),
    }));
    return { title, url: "", captured: new Date().toISOString(), classes };
  }
}
