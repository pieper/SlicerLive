// Errors that tell a script author (a person or a model) what to do next.
//
// The `sl` API is meant to be driven by generated code, where every failed call costs a round
// trip. So nothing here fails silently: a misspelt property throws with the nearest real name,
// and a bad argument throws with the list of valid ones.

export class SlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlError";
  }
}

/** Edit distance, for "did you mean". Small strings only. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, row[j], row[j - 1]);
      prev = keep;
    }
  }
  return row[b.length];
}

/** The closest of `names` to `name`, or null when nothing is close. */
export function nearest(name: string, names: readonly string[]): string | null {
  const low = name.toLowerCase();
  let best: string | null = null, bestD = Infinity;
  for (const n of names) {
    const d = distance(low, n.toLowerCase());
    if (d < bestD) { bestD = d; best = n; }
  }
  return best !== null && bestD <= Math.max(2, Math.floor(name.length / 3)) ? best : null;
}

function unknown(what: string, name: string, names: readonly string[]): SlError {
  const hint = nearest(name, names);
  return new SlError(`${what} has no "${name}".${hint ? ` Did you mean "${hint}"?` : ""} It has: ${names.join(", ")}.`);
}

/** Wrap a handle so that reading or writing a name it does not have throws, instead of
 *  returning undefined or quietly adding a property. `what` is how the script refers to it
 *  (e.g. "sl.volume"), and appears in the message. */
export function sealed<T extends object>(target: T, what: string): T {
  const names = () => Object.keys(target);
  return new Proxy(target, {
    get(t, p, r) {
      if (typeof p === "symbol" || p in t || p === "then" || p === "toJSON") return Reflect.get(t, p, r);
      throw unknown(what, p, names());
    },
    set(t, p, v, r) {
      if (typeof p === "symbol") return Reflect.set(t, p, v, r);
      if (!(p in t)) throw unknown(what, p, names());
      const d = Object.getOwnPropertyDescriptor(t, p);
      // Everything a script may assign is an accessor with a setter; the rest is fixed.
      if (d && typeof d.value === "function") throw new SlError(`${what}.${p} is a method; call it instead of assigning to it.`);
      if (!d || !d.set) throw new SlError(`${what}.${p} is read-only.`);
      return Reflect.set(t, p, v, r);
    },
    defineProperty(_t, p) {
      throw new SlError(`${what} cannot be given a new property "${String(p)}".`);
    },
  });
}

/** `value` must be one of `allowed`; returns it typed. */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  const hint = typeof value === "string" ? nearest(value, allowed) : null;
  throw new SlError(`${what} cannot be ${JSON.stringify(value)}.${hint ? ` Did you mean "${hint}"?` : ""} Use one of: ${allowed.join(", ")}.`);
}

/** `value` must be a finite number in [lo, hi]; returns it. */
export function num(value: unknown, what: string, lo = -Infinity, hi = Infinity): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SlError(`${what} must be a number, not ${JSON.stringify(value)}.`);
  }
  if (value < lo || value > hi) throw new SlError(`${what} must be between ${lo} and ${hi}, not ${value}.`);
  return value;
}

/** `value` must be a point [r, a, s] in mm; returns it as a fresh tuple. */
export function ras(value: unknown, what: string): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3 || value.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
    throw new SlError(`${what} must be a RAS point [r, a, s] in mm, not ${JSON.stringify(value)}.`);
  }
  return [value[0], value[1], value[2]];
}

/** Unknown keys in an options object throw, naming the valid ones. */
export function options<T extends object>(value: unknown, allowed: readonly (keyof T & string)[], what: string): Partial<T> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new SlError(`${what} must be an object of options.`);
  for (const k of Object.keys(value)) {
    if (!(allowed as readonly string[]).includes(k)) throw unknown(what, k, allowed);
  }
  return value as Partial<T>;
}
