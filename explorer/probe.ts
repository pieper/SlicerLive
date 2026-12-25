// What is alive in a running program, seen as classes and instances.
//
// `summarize` takes any list of objects and reports the user-defined classes among them: how many
// instances, the prototype chain with the members each level defines (so each method is credited
// to the class that really supplies it), members replaced on a single instance, and which classes'
// instances point at which. It reads property descriptors and never calls a getter. It has no
// outside references, because live.ts sends its source text into the page under inspection.

export interface LiveClass {
  name: string; count: number;
  /** Nearest first: the class itself, then what it extends, down to (not including) Object. */
  chain: { name: string; own: string[] }[];
  /** Prototype methods that some instance replaces with its own function. */
  overridden: string[];
  /** How many instances carry such a replacement. */
  overrides: number;
  location?: string;
  refs: { key: string; to: string; n: number }[];
  heldBy: { key: string; from: string; n: number }[];
}
export interface LiveModel { title: string; url: string; captured: string; classes: LiveClass[] }

export function summarize(objects: unknown[]): LiveClass[] {
  const src = Function.prototype.toString;
  const isUserClass = (f: unknown): f is { name: string; prototype: object } => { try { return typeof f === "function" && /^class\b/.test(src.call(f)); } catch { return false; } };
  type Rec = { ctor: object; c: LiveClass; refs: Map<string, { key: string; to: object; n: number }>; over: Set<string> };
  const recs = new Map<object, Rec>(), names = new Map<string, number>();
  const seenProto = new Map<object, object | null>();
  const ctorOf = (o: unknown): object | null => {
    if (o === null || typeof o !== "object") return null;
    let p: object | null; try { p = Object.getPrototypeOf(o); } catch { return null; }
    if (!p) return null;
    if (seenProto.has(p)) return seenProto.get(p)!;
    const d = Object.getOwnPropertyDescriptor(p, "constructor"), f = d && d.value;
    const c = isUserClass(f) && f.prototype === p ? f as object : null;
    seenProto.set(p, c); return c;
  };
  const rec = (ctor: { name: string; prototype: object }): Rec => {
    let r = recs.get(ctor); if (r) return r;
    const base = ctor.name || "(anonymous class)", k = (names.get(base) ?? 0) + 1; names.set(base, k);
    const chain: LiveClass["chain"] = [];
    for (let p: object | null = ctor.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, "constructor"), f = d && d.value as { name?: string } | undefined;
      chain.push({ name: (f && f.name) || "(anonymous)", own: Object.getOwnPropertyNames(p).filter((n) => n !== "constructor").sort() });
    }
    r = { ctor, c: { name: k > 1 ? `${base}~${k}` : base, count: 0, chain, overridden: [], overrides: 0, refs: [], heldBy: [] }, refs: new Map(), over: new Set() };
    recs.set(ctor, r); return r;
  };
  const found: [object, Rec][] = [];
  for (const o of objects) { const c = ctorOf(o); if (c) { const r = rec(c as { name: string; prototype: object }); r.c.count++; found.push([o as object, r]); } }
  for (const [o, r] of found) {
    const inherited = new Set(r.c.chain.flatMap((l) => l.own));
    let replaced = false;
    const note = (key: string, v: unknown) => { const c = ctorOf(v); if (!c) return; const id = key + "\u0000" + rec(c as { name: string; prototype: object }).c.name; const e = r.refs.get(id); if (e) e.n++; else r.refs.set(id, { key, to: c, n: 1 }); };
    const ds = Object.getOwnPropertyDescriptors(o);
    for (const key of Object.keys(ds)) {
      const d = ds[key]; if (!("value" in d)) continue;
      const v = d.value;
      if (typeof v === "function") { if (inherited.has(key)) { r.over.add(key); replaced = true; } continue; }
      if (v === null || typeof v !== "object") continue;
      note(key, v);
      let i = 0;
      if (Array.isArray(v)) { for (const x of v) { if (i++ > 64) break; note(key, x); } }
      else if (v instanceof Map) { for (const x of v.values()) { if (i++ > 64) break; note(key, x); } }
      else if (v instanceof Set) { for (const x of v) { if (i++ > 64) break; note(key, x); } }
    }
    if (replaced) r.c.overrides++;
  }
  for (const r of recs.values()) {
    r.c.overridden = [...r.over].sort();
    for (const e of r.refs.values()) {
      const to = recs.get(e.to)!;
      r.c.refs.push({ key: e.key, to: to.c.name, n: e.n });
      to.c.heldBy.push({ key: e.key, from: r.c.name, n: e.n });
    }
  }
  return [...recs.values()].map((r) => r.c).filter((c) => c.count > 0).sort((a, b) => a.name.localeCompare(b.name));
}
