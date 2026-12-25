// Shape A: a node kind is a TypeScript class, defined from source text (types/registry.ts).
import { LiveScene } from "../../render/livescene.ts";
import { coreRegistry, read } from "../deno.ts";
import { SceneNode } from "../registry.ts";
import type { Adapter } from "./adapter.ts";

export const doc = () => `You define node kinds by writing TypeScript classes. Your answer is TypeScript source text containing only classes, interfaces and type aliases (no imports, no top-level functions or statements). It is type-checked (strict, noImplicitOverride) and then installed.

These declarations are already in scope:

\`\`\`ts
${read("prelude.d.ts").split("\n").filter((l) => !l.startsWith("//")).join("\n").trim()}
\`\`\`

The core node classes, which you can extend:

\`\`\`ts
${["markup", "segmentation"].map((n) => read(`core/${n}.ts`).replace(/\/\/\/ <reference[^\n]*\n\n?/, "").trim()).join("\n\n")}
\`\`\`

Rules: a class has no constructor; every field needs a default or to be optional (a Ref<T>[] field needs neither: it starts empty); a field's default is a plain JSON value; a method that returns nothing is a command (it may change \`this\`, and only \`this\`); a getter or a method that returns a value is a query; write \`override\` when redefining an inherited member; a node made with scene.create holds the defaults.`;

export function adapter(): Adapter {
  const reg = coreRegistry(), scene = reg.attach(new LiveScene("http://x/", []));
  // deno-lint-ignore no-explicit-any
  const h = (id: string) => { const n = scene.get(id); if (!n) throw new Error(`no node ${id}`); return n as any; };
  return {
    install(answer) { const r = reg.define(answer, { unit: "answer" }); return r.ok ? [] : r.diagnostics.map((d) => `line ${d.line}: ${d.message}`); },
    create: (kind, fields) => scene.create(kind, fields).id,
    cmd(id, name, args = {}) {
      const node = h(id), m = reg.typeOf(scene.scene.nodes.get(id))?.method(name);
      if (!m || typeof node[name] !== "function") throw new Error(`MISSING: no command ${name}`);
      node[name](...m.desc.params.map((p) => p.shape.k === "ref" && typeof args[p.name] === "string" ? scene.get(args[p.name] as string) : args[p.name]));
    },
    set(id, field, value) { const node = h(id), t = reg.typeOf(scene.scene.nodes.get(id)); h(id)[field] = t?.allFields()[field]?.shape.k === "ref" ? (Array.isArray(value) ? value.map((x) => scene.get(x)) : scene.get(value as string)) : value; void node; },
    get(id, name) {
      const node = h(id); if (!(name in node)) throw new Error(`MISSING: no member ${name}`);
      const v = typeof node[name] === "function" ? node[name]() : node[name];
      const out = (x: unknown): unknown => x instanceof SceneNode ? x.id : Array.isArray(x) ? x.map(out) : x === undefined ? undefined : JSON.parse(JSON.stringify(x));
      return out(v);
    },
    raw: (id) => JSON.parse(JSON.stringify(scene.scene.nodes.get(id))),
  };
}
