// From TypeScript declarations to descriptions the running program keeps.
//
// A unit of source is read once, syntactically, into TypeDesc (a node class), RecordDesc (an
// interface: plain data) and alias entries. The descriptions are ordinary objects: the registry
// holds them, validators are generated from them, the browser shows them, and they are what gets
// exported for other languages. Only a subset of TypeScript describes data, and anything outside
// it is reported here with a message that says what to write instead.
import type ts from "npm:typescript@5.6.3";
import type TS from "npm:typescript@5.6.3";

export type Shape =
  | { k: "boolean" } | { k: "string" } | { k: "any" } | { k: "null" }
  | { k: "number"; int?: true; unit?: string }
  | { k: "enum"; values: (string | number | boolean)[] }
  | { k: "array"; of: Shape; len?: number }
  | { k: "tuple"; items: Shape[] }
  | { k: "object"; fields: Record<string, FieldDesc> }
  | { k: "map"; of: Shape }
  | { k: "union"; of: Shape[] }
  | { k: "named"; name: string }          // a record or alias, looked up when used
  | { k: "ref"; to: string; many?: true };  // a link to a node, stored in refs

export interface FieldDesc { shape: Shape; optional?: true; nullable?: true; default?: unknown; doc?: string; line?: number }
export interface ParamDesc { name: string; shape: Shape; optional?: true }
export interface MethodDesc {
  name: string;
  /** command: returns nothing, runs as a cmd op. query: returns a value. getter: a computed
   *  field. helper: private. static: on the class. */
  kind: "command" | "query" | "getter" | "setter" | "helper" | "static";
  params: ParamDesc[]; doc: string; line: number; end: number; sig: string; override?: true;
}
export interface TypeDesc {
  name: string; unit: string; doc: string; line: number;
  extends: string;
  /** The `static type` this class declares, if it introduces one. */
  ownType?: string;
  abstract?: true;
  fields: Record<string, FieldDesc>;
  methods: Record<string, MethodDesc>;
}
export interface RecordDesc { name: string; unit: string; doc: string; line: number; extends: string[]; fields: Record<string, FieldDesc>; tag?: string }
export interface AliasDesc { name: string; unit: string; doc: string; shape: Shape }
export interface Diagnostic { unit: string; line: number; col: number; message: string; code?: number }
export interface UnitDesc { types: TypeDesc[]; records: RecordDesc[]; aliases: AliasDesc[]; diagnostics: Diagnostic[] }

/** Names the prelude gives a meaning beyond their TypeScript type. */
const MARKERS: Record<string, Shape> = {
  Int: { k: "number", int: true },
  Mm: { k: "number", unit: "mm" },
  Matrix4: { k: "array", of: { k: "number" }, len: 16 },
};

export function reflectUnit(ts: typeof TS, sf: ts.SourceFile, unit: string, checker?: ts.TypeChecker): UnitDesc {
  const out: UnitDesc = { types: [], records: [], aliases: [], diagnostics: [] };
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf));
  const bad = (n: ts.Node, message: string) => { const p = at(n); out.diagnostics.push({ unit, line: p.line + 1, col: p.character + 1, message }); };
  const line = (n: ts.Node) => at(n).line + 1;
  const docOf = (n: ts.Node) => { const c = (n as unknown as { jsDoc?: { comment?: unknown }[] }).jsDoc?.at(-1)?.comment; return typeof c === "string" ? c.replace(/\s+/g, " ").trim() : ""; };
  const tagOf = (n: ts.Node, tag: string) => { for (const t of ts.getJSDocTags(n)) if (t.tagName.text === tag) return typeof t.comment === "string" ? t.comment.trim() : ""; };
  const has = (n: ts.Node, k: ts.SyntaxKind) => !!(ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === k));

  const shapeOf = (t: ts.TypeNode | undefined, where: ts.Node): Shape => {
    if (!t) { bad(where, "Give this a type: the scene needs to know its shape."); return { k: "any" }; }
    switch (t.kind) {
      case ts.SyntaxKind.BooleanKeyword: return { k: "boolean" };
      case ts.SyntaxKind.NumberKeyword: return { k: "number" };
      case ts.SyntaxKind.StringKeyword: return { k: "string" };
      case ts.SyntaxKind.UnknownKeyword: return { k: "any" };
      case ts.SyntaxKind.AnyKeyword: bad(t, "`any` turns checking off. Write `unknown` for data of any shape."); return { k: "any" };
    }
    if (ts.isParenthesizedTypeNode(t)) return shapeOf(t.type, where);
    if (ts.isLiteralTypeNode(t)) {
      const l = t.literal;
      if (l.kind === ts.SyntaxKind.NullKeyword) return { k: "null" };
      if (ts.isStringLiteral(l)) return { k: "enum", values: [l.text] };
      if (ts.isNumericLiteral(l)) return { k: "enum", values: [+l.text] };
      if (l.kind === ts.SyntaxKind.TrueKeyword || l.kind === ts.SyntaxKind.FalseKeyword) return { k: "enum", values: [l.kind === ts.SyntaxKind.TrueKeyword] };
    }
    if (ts.isArrayTypeNode(t)) return { k: "array", of: shapeOf(t.elementType, where) };
    if (ts.isTupleTypeNode(t)) {
      const items = t.elements.map((e) => shapeOf(ts.isNamedTupleMember(e) ? e.type : e, where));
      const first = JSON.stringify(items[0]);
      return items.length && items.every((i) => JSON.stringify(i) === first) ? { k: "array", of: items[0], len: items.length } : { k: "tuple", items };
    }
    if (ts.isUnionTypeNode(t)) {
      const parts = t.types.map((x) => shapeOf(x, where)).filter((s) => s.k !== "null");
      if (parts.every((s) => s.k === "enum")) return { k: "enum", values: parts.flatMap((s) => (s as { values: (string | number | boolean)[] }).values) };
      return parts.length === 1 ? parts[0] : { k: "union", of: parts };
    }
    if (ts.isTypeLiteralNode(t)) return { k: "object", fields: fieldsOf(t.members) };
    if (ts.isTypeReferenceNode(t)) {
      const name = t.typeName.getText(sf), a = t.typeArguments ?? [];
      if (MARKERS[name]) return MARKERS[name];
      if (name === "Array" || name === "ReadonlyArray") return { k: "array", of: shapeOf(a[0], where) };
      if (name === "Record") return { k: "map", of: shapeOf(a[1], where) };
      if (name === "Ref") return { k: "ref", to: a[0]?.getText(sf) ?? "SceneNode" };
      if (a.length) { bad(t, `${name}<…> cannot describe scene data. Use arrays, tuples, records, Record<string, T> or Ref<T>.`); return { k: "any" }; }
      return { k: "named", name };
    }
    bad(t, `This type cannot describe scene data: ${t.getText(sf)}. Use booleans, numbers, strings, literal unions, arrays, tuples, interfaces, Record<string, T> or Ref<T>.`);
    return { k: "any" };
  };
  const nullable = (t?: ts.TypeNode) => !!t && ts.isUnionTypeNode(t) && t.types.some((x) => ts.isLiteralTypeNode(x) && x.literal.kind === ts.SyntaxKind.NullKeyword);

  /** A field initializer, which must be a value that can be written as JSON. */
  const literal = (e: ts.Expression): unknown => {
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isNumericLiteral(e)) return +e.text;
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -e.operand.text;
    if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (e.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isArrayLiteralExpression(e)) return e.elements.map(literal);
    if (ts.isObjectLiteralExpression(e)) {
      const o: Record<string, unknown> = {};
      for (const p of e.properties) { if (ts.isPropertyAssignment(p)) o[p.name.getText(sf).replace(/^["']|["']$/g, "")] = literal(p.initializer); else bad(p, "A default value is written out in full: no spreads, shorthand or computed keys."); }
      return o;
    }
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) return literal(e.expression);
    bad(e, "A default is a plain value (number, string, boolean, null, array, object), because it is stored in the node.");
    return undefined;
  };

  const fieldOf = (el: ts.PropertyDeclaration | ts.PropertySignature): FieldDesc => {
    let shape = shapeOf(el.type, el);
    const f: FieldDesc = { shape, line: line(el) };
    if (el.questionToken) f.optional = true;
    if (nullable(el.type)) f.nullable = true;
    const init = (el as ts.PropertyDeclaration).initializer;
    if (init) { const v = literal(init); if (v !== undefined) f.default = v; }
    if (shape.k === "array" && shape.of.k === "ref") { shape = { k: "ref", to: shape.of.to, many: true }; f.shape = shape; }
    const d = docOf(el); if (d) f.doc = d;
    return f;
  };
  const fieldsOf = (members: ts.NodeArray<ts.TypeElement>): Record<string, FieldDesc> => {
    const fields: Record<string, FieldDesc> = {};
    for (const m of members) {
      if (ts.isPropertySignature(m)) fields[m.name.getText(sf)] = fieldOf(m);
      else bad(m, "A record holds data only. Methods belong on a node class.");
    }
    return fields;
  };
  const isVoid = (m: ts.MethodDeclaration): boolean => {
    if (m.type) return m.type.kind === ts.SyntaxKind.VoidKeyword;
    if (checker) { const s = checker.getSignatureFromDeclaration(m); if (s) return !!(checker.getReturnTypeOfSignature(s).flags & ts.TypeFlags.Void); }
    let returns = false;
    const walk = (n: ts.Node) => { if (ts.isFunctionLike(n) && n !== m) return; if (ts.isReturnStatement(n) && n.expression) returns = true; ts.forEachChild(n, walk); };
    if (m.body) walk(m.body);
    return !returns;
  };

  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st)) {
      if (unit === "prelude" && st.members.some((m) => !ts.isPropertySignature(m))) continue; // Scene: an API, not data
      const tag = tagOf(st, "mrson");
      out.records.push({ name: st.name.text, unit, doc: docOf(st), line: line(st), extends: (st.heritageClauses ?? []).flatMap((h) => h.types.map((e) => e.expression.getText(sf))), fields: fieldsOf(st.members), ...(tag ? { tag } : {}) });
    } else if (ts.isTypeAliasDeclaration(st)) {
      if (st.typeParameters?.length) continue; // generic helpers (Ref, NodeClass) are vocabulary, not data
      const before = out.diagnostics.length, shape = MARKERS[st.name.text] ?? shapeOf(st.type, st);
      if (unit === "prelude") out.diagnostics.length = before;
      out.aliases.push({ name: st.name.text, unit, doc: docOf(st), shape });
    } else if (ts.isClassDeclaration(st) && st.name) {
      if (has(st, ts.SyntaxKind.DeclareKeyword)) continue; // SceneNode itself, in the prelude
      const ext = st.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression.getText(sf);
      if (!ext) { bad(st, `class ${st.name.text} must extend SceneNode or another node class: a class here is a kind of scene node.`); continue; }
      if (st.typeParameters?.length) bad(st, "A node class cannot have type parameters.");
      const td: TypeDesc = { name: st.name.text, unit, doc: docOf(st), line: line(st), extends: ext, fields: {}, methods: {}, ...(has(st, ts.SyntaxKind.AbstractKeyword) ? { abstract: true as const } : {}) };
      for (const el of st.members) {
        const isStatic = has(el, ts.SyntaxKind.StaticKeyword);
        const name = el.name?.getText(sf) ?? "";
        const priv = has(el, ts.SyntaxKind.PrivateKeyword) || has(el, ts.SyntaxKind.ProtectedKeyword) || name.startsWith("#");
        if (name.startsWith("#")) { bad(el, `Write \`private ${name.slice(1)}\` instead of ${name}: a handle is not built by this class, so # members cannot be reached on it.`); continue; }
        if (ts.isConstructorDeclaration(el)) { bad(el, "A node class has no constructor: nodes are made with scene.create(Class, fields), and a handle holds no data of its own. Give fields defaults instead."); continue; }
        if (ts.isPropertyDeclaration(el)) {
          if (isStatic) {
            if (name === "type") { const v = el.initializer && literal(el.initializer); if (typeof v === "string") td.ownType = v; else bad(el, 'Write `static type = "name";` with a string.'); }
            continue; // other statics are class-side state, kept on the class
          }
          if (priv) { bad(el, "A node handle keeps no private data: every field is part of the node in the scene. Remove `private`, or compute the value in a getter."); continue; }
          if (el.initializer && (ts.isArrowFunction(el.initializer) || ts.isFunctionExpression(el.initializer))) { bad(el, "Write this as a method, so it can be overridden and replaced."); continue; }
          td.fields[name] = fieldOf(el);
          if (!el.questionToken && !el.initializer && td.fields[name].shape.k !== "ref") bad(el, `Field ${name} needs a default (\`${name}: T = value\`) or to be optional (\`${name}?: T\`), so a node can be made without it.`);
          continue;
        }
        if (ts.isMethodDeclaration(el) || ts.isGetAccessor(el) || ts.isSetAccessor(el)) {
          const start = el.getStart(sf), bodyStart = el.body?.getStart(sf) ?? el.getEnd();
          const kind: MethodDesc["kind"] = isStatic ? "static" : ts.isGetAccessor(el) ? "getter" : ts.isSetAccessor(el) ? "setter" : priv ? "helper" : isVoid(el) ? "command" : "query";
          const md: MethodDesc = {
            name, kind, doc: docOf(el), line: line(el), end: sf.getLineAndCharacterOfPosition(el.getEnd()).line + 1,
            sig: sf.text.slice(start, bodyStart).replace(/\s+/g, " ").trim(), params: [],
            ...(has(el, ts.SyntaxKind.OverrideKeyword) ? { override: true as const } : {}),
          };
          if (kind === "command") {
            if (has(el, ts.SyntaxKind.AsyncKeyword)) bad(el, `${name} returns nothing, so it is a command, and a command cannot be async: it must change the node the same way on every peer. Do the waiting in a static method and call a command with the result.`);
            for (const p of el.parameters) {
              if (!ts.isIdentifier(p.name) || p.dotDotDotToken) { bad(p, "A command's parameters are plain named values: they are written into the op as { name: value }."); continue; }
              md.params.push({ name: p.name.text, shape: shapeOf(p.type, p), ...(p.questionToken || p.initializer ? { optional: true as const } : {}) });
            }
          }
          if (kind === "setter" || (kind === "getter" && td.methods[name])) continue;
          td.methods[name] = md;
          continue;
        }
        bad(el, "A node class holds fields, methods and getters.");
      }
      out.types.push(td);
    } else if (st.kind !== ts.SyntaxKind.EmptyStatement) {
      bad(st, "A definition holds classes, interfaces and type aliases. Put a function on a class as a static method, and a constant as a static field, so it can be found and replaced.");
    }
  }
  return out;
}
