// The class model of a TypeScript program: types, members, heritage, composition, makers and member
// uses, all resolved by the checker. Pure: the compiler and the program are passed in, so the same
// code reads the repository at build time (classes.ts) and types defined in a running page
// (types/registry.ts).
import type ts from "npm:typescript@5.6.3";
import type TS from "npm:typescript@5.6.3";

export interface Member {
  name: string;
  kind: "method" | "property" | "accessor" | "constructor";
  vis: "public" | "private" | "protected";
  static?: boolean; optional?: boolean; readonly?: boolean; abstract?: boolean;
  line: number; end: number; sig: string; doc: string;
  /** The type that first declares this member, when this one implements or overrides it. */
  from?: string;
}
export interface TypeDecl {
  id: string; name: string; file: string; line: number; end: number; doc: string; exported: boolean;
  kind: "class" | "interface";
  /** protocol: an interface with behaviour. record: an interface of data only. */
  role: "class" | "protocol" | "record";
  abstract?: boolean;
  /** A class expression inside a function: a class made at run time. */
  dynamic?: boolean;
  /** Type ids where resolved, else the name as written (`Error`). */
  extends: string[]; implements: string[];
  members: Member[];
  /** Composition: tracked types this one holds in a member. */
  has: { member: string; type: string; many: boolean }[];
}
/** Where an instance of a type comes into being. */
export interface Maker {
  type: string; how: "new" | "literal" | "returns"; file: string; line: number; in: string;
  /** For an object literal: the members of the protocol it supplies. */
  keys?: string[];
}
/** A use of a member: `to` is `typeId.member`, `in` the declaration the use sits in. */
export interface Ref { to: string; file: string; line: number; in: string; call: boolean }
export interface ClassModel { types: TypeDecl[]; makers: Maker[]; refs: Ref[]; files: number; errors: number }

const squeeze = (s: string, n = 220) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

/** `tracked` holds the file names to report on; `rel` gives the name each is reported under. */
export function modelOfProgram(ts: typeof TS, program: ts.Program, tracked: Set<string>, rel: (sf: ts.SourceFile) => string): ClassModel {
  const checker = program.getTypeChecker();
  const lineOf = (sf: ts.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const docOf = (n: ts.Node) => { const c = (n as unknown as { jsDoc?: { comment?: unknown }[] }).jsDoc?.at(-1)?.comment; return typeof c === "string" ? squeeze(c, 400) : ""; };
  const mods = (n: ts.Node) => new Set((ts.canHaveModifiers(n) ? ts.getModifiers(n) ?? [] : []).map((m) => m.kind));

  const types: TypeDecl[] = [], byNode = new Map<ts.Node, TypeDecl>(), memberNode = new Map<ts.Node, string>();
  const ids = new Set<string>();

  /** The tracked type a symbol stands for, following import aliases. */
  const typeOfSymbol = (s?: ts.Symbol): TypeDecl | undefined => {
    if (!s) return;
    if (s.flags & ts.SymbolFlags.Alias) { try { s = checker.getAliasedSymbol(s); } catch { return; } }
    for (const d of s.declarations ?? []) { const t = byNode.get(d) ?? (ts.isVariableDeclaration(d) && d.initializer ? byNode.get(d.initializer) : undefined); if (t) return t; }
  };
  const isFn = (t?: ts.TypeNode) => !!t && (ts.isFunctionTypeNode(t) || (ts.isParenthesizedTypeNode(t) && ts.isFunctionTypeNode(t.type)));

  // ── pass 1: every class, interface and object type alias, with its members ──
  const declare = (sf: ts.SourceFile, node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration, name: string, dynamic: boolean) => {
    const body = ts.isTypeAliasDeclaration(node) ? (node.type as ts.TypeLiteralNode) : node;
    const file = rel(sf);
    let id = `${file}#${name}`; for (let k = 2; ids.has(id); k++) id = `${file}#${name}~${k}`;
    ids.add(id);
    const m = mods(node), isClass = ts.isClassLike(node);
    const members: Member[] = [];
    for (const el of (body as ts.ClassLikeDeclaration).members as ts.NodeArray<ts.Node>) {
      const em = mods(el);
      const vis = em.has(ts.SyntaxKind.PrivateKeyword) || ((el as ts.PropertyDeclaration).name && ts.isPrivateIdentifier((el as ts.PropertyDeclaration).name)) ? "private" : em.has(ts.SyntaxKind.ProtectedKeyword) ? "protected" : "public";
      let kind: Member["kind"], mname: string;
      if (ts.isConstructorDeclaration(el)) { kind = "constructor"; mname = "constructor"; }
      else if (ts.isMethodDeclaration(el) || ts.isMethodSignature(el)) { kind = "method"; mname = el.name.getText(sf); }
      else if (ts.isGetAccessor(el) || ts.isSetAccessor(el)) { kind = "accessor"; mname = el.name.getText(sf); }
      else if (ts.isPropertyDeclaration(el) || ts.isPropertySignature(el)) {
        mname = el.name.getText(sf);
        const init = (el as ts.PropertyDeclaration).initializer;
        kind = isFn(el.type) || (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) ? "method" : "property";
      } else continue;
      if (members.some((x) => x.name === mname && x.kind === kind)) continue; // overload or get/set pair
      const bodyStart = (el as ts.MethodDeclaration).body?.getStart(sf) ?? el.getEnd();
      members.push({
        name: mname, kind, vis, line: lineOf(sf, el.getStart(sf)), end: lineOf(sf, el.getEnd()),
        sig: squeeze(sf.text.slice(el.getStart(sf), bodyStart).replace(/[;{]\s*$/, "")), doc: docOf(el),
        ...(em.has(ts.SyntaxKind.StaticKeyword) ? { static: true } : {}), ...((el as ts.PropertySignature).questionToken ? { optional: true } : {}),
        ...(em.has(ts.SyntaxKind.ReadonlyKeyword) ? { readonly: true } : {}), ...(em.has(ts.SyntaxKind.AbstractKeyword) ? { abstract: true } : {}),
      });
      memberNode.set(el, `${id}.${mname}`);
      // constructor parameter properties are members too
      if (ts.isConstructorDeclaration(el)) for (const p of el.parameters) {
        const pm = mods(p); if (![ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].some((k) => pm.has(k))) continue;
        members.push({ name: p.name.getText(sf), kind: "property", vis: pm.has(ts.SyntaxKind.PrivateKeyword) ? "private" : pm.has(ts.SyntaxKind.ProtectedKeyword) ? "protected" : "public", line: lineOf(sf, p.getStart(sf)), end: lineOf(sf, p.getEnd()), sig: squeeze(p.getText(sf)), doc: "" });
        memberNode.set(p, `${id}.${p.name.getText(sf)}`);
      }
    }
    const t: TypeDecl = {
      id, name, file, line: lineOf(sf, node.getStart(sf)), end: lineOf(sf, node.getEnd()), doc: docOf(node),
      exported: m.has(ts.SyntaxKind.ExportKeyword), kind: isClass ? "class" : "interface",
      role: isClass ? "class" : members.some((x) => x.kind === "method") ? "protocol" : "record",
      ...(m.has(ts.SyntaxKind.AbstractKeyword) ? { abstract: true } : {}), ...(dynamic ? { dynamic: true } : {}),
      extends: [], implements: [], members, has: [],
    };
    types.push(t); byNode.set(node, t);
  };
  const inFunction = (n: ts.Node) => { for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return true; return false; };
  const sources = program.getSourceFiles().filter((sf) => tracked.has(sf.fileName));
  for (const sf of sources) {
    const visit = (n: ts.Node) => {
      if (ts.isClassDeclaration(n) && n.name) declare(sf, n, n.name.text, inFunction(n));
      else if (ts.isClassExpression(n)) declare(sf, n, n.name?.text ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name.getText(sf) : `class@${lineOf(sf, n.getStart(sf))}`), inFunction(n));
      else if (ts.isInterfaceDeclaration(n)) declare(sf, n, n.name.text, false);
      else if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) declare(sf, n, n.name.text, false);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const byId = new Map(types.map((t) => [t.id, t]));

  // ── pass 2: heritage, composition, and which declaration each member answers to ──
  for (const [node, t] of byNode) {
    const sf = node.getSourceFile();
    for (const h of (node as ts.ClassLikeDeclaration).heritageClauses ?? []) for (const e of h.types) {
      const target = typeOfSymbol(checker.getSymbolAtLocation(e.expression))?.id ?? e.expression.getText(sf);
      (h.token === ts.SyntaxKind.ImplementsKeyword ? t.implements : t.extends).push(target);
    }
    const body = ts.isTypeAliasDeclaration(node) ? node.type as ts.TypeLiteralNode : node as ts.ClassLikeDeclaration;
    const hold = (member: string, tn: ts.TypeNode | undefined, at: ts.Node) => {
      const seen = new Set<string>();
      const add = (id: string, many: boolean) => { if (id !== t.id && !seen.has(id)) { seen.add(id); t.has.push({ member, type: id, many }); } };
      if (tn) {
        const walk = (n: ts.Node, many: boolean) => {
          if (ts.isFunctionTypeNode(n)) return;
          if (ts.isTypeReferenceNode(n)) {
            const hit = typeOfSymbol(checker.getSymbolAtLocation(n.typeName));
            if (hit) add(hit.id, many);
            const coll = /^(Array|ReadonlyArray|Map|Set|WeakMap|Record)$/.test(n.typeName.getText(sf));
            for (const a of n.typeArguments ?? []) walk(a, many || coll);
            return;
          }
          ts.forEachChild(n, (c) => walk(c, many || ts.isArrayTypeNode(n)));
        };
        walk(tn, false);
      } else {
        const ty = checker.getTypeAtLocation(at), hit = typeOfSymbol(ty.aliasSymbol ?? ty.getSymbol());
        if (hit) add(hit.id, false);
      }
    };
    for (const el of body.members as ts.NodeArray<ts.Node>) {
      if (ts.isPropertyDeclaration(el) || ts.isPropertySignature(el)) { if (!isFn(el.type)) hold(el.name.getText(sf), el.type, el); }
      else if (ts.isConstructorDeclaration(el)) for (const p of el.parameters) if (memberNode.has(p)) hold(p.name.getText(sf), p.type, p);
    }
  }
  /** Every type above `t`, nearest first. */
  const supers = (t: TypeDecl, seen = new Set<string>()): TypeDecl[] => {
    const out: TypeDecl[] = [];
    for (const id of [...t.extends, ...t.implements]) { const s = byId.get(id); if (!s || seen.has(id)) continue; seen.add(id); out.push(s, ...supers(s, seen)); }
    return out;
  };
  for (const t of types) {
    const up = supers(t); if (!up.length) continue;
    for (const m of t.members) { if (m.kind === "constructor" || m.static) continue; const first = up.findLast((s) => s.members.some((x) => x.name === m.name)); if (first) m.from = first.id; }
  }

  // ── pass 3: who makes each type, and who uses each member ──
  const makers: Maker[] = [], refs: Ref[] = [];
  const seenMaker = new Set<string>();
  const unwrap = (ty: ts.Type): ts.Type[] => {
    if (ty.isUnion()) return ty.types.flatMap(unwrap);
    const name = ty.getSymbol()?.name;
    if ((name === "Promise" || name === "Array") && (ty as ts.TypeReference).typeArguments?.length) return unwrap((ty as ts.TypeReference).typeArguments![0]);
    return [ty];
  };
  for (const sf of sources) {
    const file = rel(sf);
    const enclosing = (n: ts.Node): string => {
      let fn = "";
      for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
        const m = memberNode.get(p); if (m) return m;
        if (!fn && ts.isFunctionDeclaration(p) && p.name) fn = p.name.text;
        if (!fn && ts.isVariableDeclaration(p) && ts.isSourceFile(p.parent?.parent?.parent ?? p)) fn = p.name.getText(sf);
        if (ts.isSourceFile(p)) break;
      }
      return fn ? `${file}#${fn}` : file;
    };
    const make = (t: TypeDecl | undefined, how: Maker["how"], n: ts.Node, keys?: string[]) => {
      if (!t) return;
      const m: Maker = { type: t.id, how, file, line: lineOf(sf, n.getStart(sf)), in: enclosing(n), ...(keys ? { keys } : {}) };
      const k = `${m.type}|${how}|${file}|${m.line}`; if (!seenMaker.has(k)) { seenMaker.add(k); makers.push(m); }
    };
    const visit = (n: ts.Node) => {
      if (ts.isNewExpression(n)) make(typeOfSymbol(checker.getSymbolAtLocation(n.expression)), "new", n);
      else if (ts.isObjectLiteralExpression(n)) {
        const ct = checker.getContextualType(n);
        if (ct) for (const u of unwrap(ct)) { const t = typeOfSymbol(u.aliasSymbol ?? u.getSymbol()); if (t?.role === "protocol") make(t, "literal", n, n.properties.map((p) => p.name?.getText(sf) ?? "").filter((k) => t.members.some((m) => m.name === k))); }
      } else if ((ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && (ts.isSourceFile(n.parent) || (ts.isVariableDeclaration(n.parent) && ts.isSourceFile(n.parent.parent?.parent?.parent ?? n)))) {
        const sig = checker.getSignatureFromDeclaration(n);
        if (sig) for (const u of unwrap(checker.getReturnTypeOfSignature(sig))) { const t = typeOfSymbol(u.aliasSymbol ?? u.getSymbol()); if (t && t.role !== "record") make(t, "returns", n); }
      } else if (ts.isPropertyAccessExpression(n)) {
        const s = checker.getSymbolAtLocation(n.name), call = ts.isCallExpression(n.parent) && n.parent.expression === n;
        for (const d of s?.declarations ?? []) {
          const to = memberNode.get(d); if (!to) continue;
          const isMethod = ts.isMethodDeclaration(d) || ts.isMethodSignature(d) || call;
          if (isMethod) refs.push({ to, file, line: lineOf(sf, n.name.getStart(sf)), in: enclosing(n), call });
          break;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const errors = program.getSyntacticDiagnostics().length;
  return { types, makers, refs, files: sources.length, errors };
}
