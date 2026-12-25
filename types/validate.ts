// Validators generated from type descriptions, and the projection of a description onto the
// field-table vocabulary of mrson/schema.
//
// A validator is JavaScript source built from the description and compiled once with
// `new Function`, so checking a node costs a few comparisons per field and nothing is
// interpreted. Named records are called through a table and looked up at call time, so
// redefining a record takes effect in every validator that mentions it.
import type { FieldDesc, RecordDesc, Shape } from "./reflect.ts";

export interface Issue { path: string; message: string }
export type Check = (value: unknown, path: string, issues: Issue[]) => void;
/** Where a generated validator finds the checks for named shapes. */
export type Named = Record<string, Check | undefined>;

const q = JSON.stringify;
let uid = 0;

/** Statements that push onto `E` whatever is wrong with expression `v` (a simple variable). */
function gen(s: Shape, v: string, p: string): string {
  const say = (what: string) => `E.push({path:${p},message:${q(what + ", got ")}+show(${v})});`;
  switch (s.k) {
    case "any": return "";
    case "null": return `if(${v}!==null){${say("expected null")}}`;
    case "boolean": return `if(typeof ${v}!=="boolean"){${say("expected true or false")}}`;
    case "string": return `if(typeof ${v}!=="string"){${say("expected a string")}}`;
    case "number": return s.int
      ? `if(!Number.isInteger(${v})){${say("expected a whole number")}}`
      : `if(typeof ${v}!=="number"||!Number.isFinite(${v})){${say("expected a number")}}`;
    case "enum": return `if(${s.values.map((x) => `${v}!==${q(x)}`).join("&&")}){${say("expected one of " + s.values.map((x) => q(x)).join(", "))}}`;
    case "array": { const i = `i${++uid}`, x = `x${uid}`;
      return `if(!Array.isArray(${v})){${say(s.len ? `expected an array of ${s.len}` : "expected an array")}}else{` +
        (s.len ? `if(${v}.length!==${s.len}){E.push({path:${p},message:"expected ${s.len} items, got "+${v}.length});}` : "") +
        (s.of.k === "any" ? "" : `for(let ${i}=0;${i}<${v}.length;${i}++){const ${x}=${v}[${i}];${gen(s.of, x, `${p}+"/"+${i}`)}}`) + `}`; }
    case "tuple": return `if(!Array.isArray(${v})||${v}.length!==${s.items.length}){${say(`expected ${s.items.length} items`)}}else{` +
      s.items.map((it, i) => { const x = `x${++uid}`; return `{const ${x}=${v}[${i}];${gen(it, x, `${p}+"/${i}"`)}}`; }).join("") + `}`;
    case "object": return `if(${v}===null||typeof ${v}!=="object"||Array.isArray(${v})){${say("expected an object")}}else{${genFields(s.fields, v, p)}}`;
    case "map": { const k = `k${++uid}`, x = `x${uid}`;
      return `if(${v}===null||typeof ${v}!=="object"||Array.isArray(${v})){${say("expected an object")}}else{` +
        (s.of.k === "any" ? "" : `for(const ${k} in ${v}){const ${x}=${v}[${k}];${gen(s.of, x, `${p}+"/"+${k}`)}}`) + `}`; }
    case "union": { const n = `n${++uid}`, t = `t${uid}`;
      return `{const ${n}=E.length;let ${t}=false;` + s.of.map((o) => `if(!${t}){${gen(o, v, p)}if(E.length===${n})${t}=true;else E.length=${n};}`).join("") +
        `if(!${t}){${say("matches none of the allowed types")}}}`; }
    case "named": return `{const c=N[${q(s.name)}];if(c)c(${v},${p},E);}`;
    case "ref": return s.many
      ? `if(!Array.isArray(${v})||${v}.some((x)=>typeof x!=="string")){${say("expected a list of node ids")}}`
      : `if(!Array.isArray(${v})||${v}.length>1||${v}.some((x)=>typeof x!=="string")){${say("expected at most one node id, in an array")}}`;
  }
}

function genFields(fields: Record<string, FieldDesc>, v: string, p: string): string {
  let out = "";
  for (const [name, f] of Object.entries(fields)) {
    if (f.shape.k === "ref") continue; // links live in refs, checked by the node validator
    const x = `f${++uid}`, fp = `${p}+${q("/" + name)}`;
    const missing = f.optional || f.default !== undefined ? "" : `E.push({path:${fp},message:"missing"});`;
    out += `{const ${x}=${v}[${q(name)}];if(${x}===undefined){${missing}}else if(${x}===null){${f.nullable ? "" : `E.push({path:${fp},message:"null is not allowed here"});`}}else{${gen(f.shape, x, fp)}}}`;
  }
  return out;
}

const SHOW = `const show=(x)=>{const s=typeof x==="string"?JSON.stringify(x):x===undefined?"nothing":typeof x==="object"&&x!==null?(Array.isArray(x)?"an array of "+x.length:"an object"):String(x);return s.length>40?s.slice(0,39)+"…":s;};`;

/** A check for one shape (a command argument, an alias). */
export function compileShape(shape: Shape, named: Named): Check {
  return new Function("N", `${SHOW}return function(v,P,E){${gen(shape, "v", "P")}};`)(named) as Check;
}

/** A check for a record: `fields` are all of its fields, inherited ones included. */
export function compileFields(fields: Record<string, FieldDesc>, named: Named): Check {
  const refs = Object.entries(fields).filter(([, f]) => f.shape.k === "ref");
  const refCheck = refs.length
    ? `{const r=v.refs;if(r!==undefined){if(r===null||typeof r!=="object"){E.push({path:P+"/refs",message:"expected an object of id lists"});}else{` +
      refs.map(([name, f]) => { const x = `r${++uid}`; return `{const ${x}=r[${q(name)}];if(${x}!==undefined){${gen(f.shape, x, `P+${q("/refs/" + name)}`)}}}`; }).join("") + `}}}`
    : "";
  return new Function("N", `${SHOW}return function(v,P,E){if(v===null||typeof v!=="object"||Array.isArray(v)){E.push({path:P,message:"expected an object, got "+show(v)});return;}${genFields(fields, "v", "P")}${refCheck}};`)(named) as Check;
}

// ── the mrson/schema field-table vocabulary ──────────────────────────────────

export interface TableField { kind: string; values?: unknown[]; len?: number; innerLen?: number; itemRequired?: string[]; nullable?: true }

/** One field as mrson/schema/mrson-core.schema.json would write it. */
export function tableField(f: FieldDesc, records: (name: string) => RecordDesc | undefined, alias: (name: string) => Shape | undefined, allFields: (r: RecordDesc) => Record<string, FieldDesc>): TableField {
  const resolve = (s: Shape): Shape => { for (let i = 0; i < 8 && s.k === "named"; i++) { const a = alias(s.name); if (!a) break; s = a; } return s; };
  const kindOf = (s0: Shape): TableField => {
    const s = resolve(s0);
    switch (s.k) {
      case "boolean": return { kind: "bool" };
      case "string": return { kind: "string" };
      case "number": return { kind: s.int ? "int" : "number" };
      case "enum": return { kind: "enum", values: s.values };
      case "array": {
        const of = resolve(s.of);
        if (of.k === "number") return { kind: of.int ? "int[]" : "number[]", ...(s.len ? { len: s.len } : {}) };
        if (of.k === "string") return { kind: "string[]" };
        if (of.k === "array" && resolve(of.of).k === "number") return { kind: "number[][]", ...(of.len ? { innerLen: of.len } : {}) };
        if (of.k === "named") { const r = records(of.name); if (r) return { kind: "object[]", itemRequired: Object.entries(allFields(r)).filter(([, x]) => !x.optional && x.default === undefined).map(([n]) => n) }; }
        if (of.k === "object") return { kind: "object[]", itemRequired: Object.entries(of.fields).filter(([, x]) => !x.optional).map(([n]) => n) };
        return { kind: "array" };
      }
      case "named": { const r = records(s.name); return { kind: r?.tag ?? "object" }; }
      case "object": case "map": return { kind: "object" };
      default: return { kind: "any" };
    }
  };
  const t = kindOf(f.shape);
  if (f.nullable) t.nullable = true;
  return t;
}
