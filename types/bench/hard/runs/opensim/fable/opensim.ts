// Native OpenSim (.osim, document version 4.x) reader and kinematics engine.
// No Python, no OpenSim: XML -> model -> body transforms, marker positions, muscle-tendon path lengths
// (fixed, conditional and moving path points; cylinder wrapping ported from OpenSim's WrapCylinder and
// GeometryPath::applyWrapObjects so that results agree with OpenSim, quirks included).
// Units and frames are OpenSim's own: metres, radians, ground frame with Y up.

// ---------------------------------------------------------------- small XML reader
export interface XmlEl { tag: string; attrs: Record<string, string>; children: XmlEl[]; text: string; parent?: XmlEl }

export function parseXml(src: string): XmlEl {
  const root: XmlEl = { tag: "#root", attrs: {}, children: [], text: "" };
  let cur = root, i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) cur.text += src.slice(i, lt);
    if (src.startsWith("<!--", lt)) { const e = src.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (src.startsWith("<?", lt)) { const e = src.indexOf("?>", lt + 2); i = e < 0 ? n : e + 2; continue; }
    if (src.startsWith("<![CDATA[", lt)) { const e = src.indexOf("]]>", lt); cur.text += src.slice(lt + 9, e); i = e + 3; continue; }
    if (src.startsWith("<!", lt)) { const e = src.indexOf(">", lt); i = e + 1; continue; }
    const gt = src.indexOf(">", lt);
    if (gt < 0) break;
    let body = src.slice(lt + 1, gt);
    i = gt + 1;
    if (body[0] === "/") { if (cur.parent) cur = cur.parent; continue; }
    const selfClose = body.endsWith("/");
    if (selfClose) body = body.slice(0, -1);
    const m = /^([^\s]+)\s*([\s\S]*)$/.exec(body)!;
    const el: XmlEl = { tag: m[1], attrs: {}, children: [], text: "", parent: cur };
    for (const a of m[2].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attrs[a[1]] = a[2] ?? a[3];
    cur.children.push(el);
    if (!selfClose) cur = el;
  }
  return root;
}
const child = (e: XmlEl | undefined, tag: string) => e?.children.find((c) => c.tag === tag);
const kids = (e: XmlEl | undefined, tag: string) => e ? e.children.filter((c) => c.tag === tag) : [];
const text = (e: XmlEl | undefined, tag: string) => child(e, tag)?.text.trim();
const nums = (s: string | undefined) => (s ?? "").trim().split(/\s+/).filter((x) => x.length).map(Number);
const bool = (s: string | undefined, d: boolean) => s === undefined || s === "" ? d : s.trim().toLowerCase() === "true";
function descend(e: XmlEl, pred: (x: XmlEl) => boolean, out: XmlEl[] = []): XmlEl[] {
  for (const c of e.children) { if (pred(c)) out.push(c); descend(c, pred, out); }
  return out;
}
const lastSeg = (path: string) => path.trim().split("/").filter((x) => x.length && x !== "..").pop() ?? "";

// ---------------------------------------------------------------- vectors, rotations, transforms
export type V3 = [number, number, number];
export type M3 = number[]; // 9, row-major
export interface Xf { R: M3; p: V3 }
const I3: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scl = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3) => Math.sqrt(dot(a, a));
const dist = (a: V3, b: V3) => norm(sub(a, b));
const mmul = (a: M3, b: M3): M3 => {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
};
const mv = (m: M3, v: V3): V3 => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const mT = (m: M3): M3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
/** Rotation by `angle` about `axis` (normalised here). */
export function axisAngle(axis: V3, angle: number): M3 {
  const l = norm(axis);
  if (l === 0 || angle === 0) return I3.slice();
  const x = axis[0] / l, y = axis[1] / l, z = axis[2] / l, c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}
/** Body-fixed X-Y-Z rotation sequence (OpenSim `orientation`, `xyz_body_rotation`). */
const bodyXYZ = (a: number[]): M3 => mmul(mmul(axisAngle([1, 0, 0], a[0] ?? 0), axisAngle([0, 1, 0], a[1] ?? 0)), axisAngle([0, 0, 1], a[2] ?? 0));
const xmul = (a: Xf, b: Xf): Xf => ({ R: mmul(a.R, b.R), p: add(mv(a.R, b.p), a.p) });
const xinv = (a: Xf): Xf => { const Rt = mT(a.R); return { R: Rt, p: scl(mv(Rt, a.p), -1) }; };
const xapply = (a: Xf, v: V3): V3 => add(mv(a.R, v), a.p);
const XID: Xf = { R: I3, p: [0, 0, 0] };

// ---------------------------------------------------------------- OpenSim functions
export type Fn = (x: number[]) => number;
const ROUNDOFF = 2e-13, TINY = 1e-8;

function simmSpline(X: number[], Y: number[]): Fn {
  const n = Math.min(X.length, Y.length);
  if (n < 2) return () => Y[0] ?? 0;
  const b = new Array(n).fill(0), c = new Array(n).fill(0), d = new Array(n).fill(0);
  if (n === 2) {
    const t = Math.max(TINY, X[1] - X[0]);
    b[0] = b[1] = (Y[1] - Y[0]) / t;
  } else {
    const nm1 = n - 1, nm2 = n - 2;
    d[0] = Math.max(TINY, X[1] - X[0]);
    c[1] = (Y[1] - Y[0]) / d[0];
    for (let i = 1; i < nm1; i++) {
      d[i] = Math.max(TINY, X[i + 1] - X[i]);
      b[i] = 2 * (d[i - 1] + d[i]);
      c[i + 1] = (Y[i + 1] - Y[i]) / d[i];
      c[i] = c[i + 1] - c[i];
    }
    b[0] = -d[0]; b[nm1] = -d[nm2]; c[0] = 0; c[nm1] = 0;
    if (n > 3) {
      let d1 = Math.max(TINY, X[3] - X[1]), d2 = Math.max(TINY, X[2] - X[0]), d3 = Math.max(TINY, X[3] - X[0]);
      c[0] = c[2] / d1 - c[1] / d2;
      c[0] = c[0] * d[0] * d[0] / d3;
      d1 = Math.max(TINY, X[nm1] - X[n - 3]); d2 = Math.max(TINY, X[nm2] - X[n - 4]); d3 = Math.max(TINY, X[nm1] - X[n - 4]);
      c[nm1] = c[nm2] / d1 - c[n - 3] / d2;
      c[nm1] = -c[nm1] * d[nm2] * d[nm2] / d3;
    }
    for (let i = 1; i < n; i++) { const t = d[i - 1] / b[i - 1]; b[i] -= t * d[i - 1]; c[i] -= t * c[i - 1]; }
    c[nm1] /= b[nm1];
    for (let j = 0; j < nm1; j++) { const i = nm2 - j; c[i] = (c[i] - d[i] * c[i + 1]) / b[i]; }
    b[nm1] = (Y[nm1] - Y[nm2]) / d[nm2] + d[nm2] * (c[nm2] + 2 * c[nm1]);
    for (let i = 0; i < nm1; i++) {
      b[i] = (Y[i + 1] - Y[i]) / d[i] - d[i] * (c[i + 1] + 2 * c[i]);
      d[i] = (c[i + 1] - c[i]) / d[i];
      c[i] *= 3;
    }
    c[nm1] *= 3; d[nm1] = d[nm2];
  }
  return (xx) => {
    const x = xx[0];
    if (x < X[0]) return Y[0] + (x - X[0]) * b[0];
    if (x > X[n - 1]) return Y[n - 1] + (x - X[n - 1]) * b[n - 1];
    if (Math.abs(x - X[0]) <= ROUNDOFF) return Y[0];
    if (Math.abs(x - X[n - 1]) <= ROUNDOFF) return Y[n - 1];
    let k = 0;
    if (n >= 3) {
      let i = 0, j = n;
      for (;;) { k = (i + j) >> 1; if (x < X[k]) j = k; else if (x > X[k + 1]) i = k; else break; }
    }
    const dx = x - X[k];
    return Y[k] + dx * (b[k] + dx * (c[k] + dx * d[k]));
  };
}

/** Natural cubic spline through the points (used for NaturalCubicSpline; GCVSpline approximated the same way). */
function naturalSpline(X: number[], Y: number[]): Fn {
  const n = X.length;
  if (n < 3) return simmSpline(X, Y);
  const y2 = new Array(n).fill(0), u = new Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const sig = (X[i] - X[i - 1]) / (X[i + 1] - X[i - 1]), p = sig * y2[i - 1] + 2;
    y2[i] = (sig - 1) / p;
    u[i] = (6 * ((Y[i + 1] - Y[i]) / (X[i + 1] - X[i]) - (Y[i] - Y[i - 1]) / (X[i] - X[i - 1])) / (X[i + 1] - X[i - 1]) - sig * u[i - 1]) / p;
  }
  for (let k = n - 2; k >= 0; k--) y2[k] = y2[k] * y2[k + 1] + u[k];
  return (xx) => {
    const x = xx[0];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const k = (hi + lo) >> 1; if (X[k] > x) hi = k; else lo = k; }
    const h = X[hi] - X[lo], a = (X[hi] - x) / h, bb = (x - X[lo]) / h;
    return a * Y[lo] + bb * Y[hi] + ((a * a * a - a) * y2[lo] + (bb * bb * bb - bb) * y2[hi]) * h * h / 6;
  };
}

/** Build a function from the element that holds it (the function element itself). */
export function parseFunction(e: XmlEl | undefined): Fn | undefined {
  if (!e) return undefined;
  switch (e.tag) {
    case "Constant": { const v = Number(text(e, "value") ?? 0); return () => v; }
    case "LinearFunction": { const c = nums(text(e, "coefficients")); const a = c[0] ?? 1, b = c[1] ?? 0; return (x) => a * x[0] + b; }
    case "PolynomialFunction": { const c = nums(text(e, "coefficients")); return (x) => { let v = 0; for (const k of c) v = v * x[0] + k; return v; }; }
    case "SimmSpline": return simmSpline(nums(text(e, "x")), nums(text(e, "y")));
    case "NaturalCubicSpline": case "GCVSpline": return naturalSpline(nums(text(e, "x")), nums(text(e, "y")));
    case "PiecewiseLinearFunction": {
      const X = nums(text(e, "x")), Y = nums(text(e, "y")), n = X.length;
      return (xx) => {
        const x = xx[0];
        if (n === 1) return Y[0];
        let k = 0;
        while (k < n - 2 && x > X[k + 1]) k++;
        return Y[k] + (Y[k + 1] - Y[k]) * (x - X[k]) / (X[k + 1] - X[k]);
      };
    }
    case "PiecewiseConstantFunction": {
      const X = nums(text(e, "x")), Y = nums(text(e, "y"));
      return (xx) => { let k = 0; while (k < X.length - 1 && xx[0] >= X[k + 1]) k++; return Y[k]; };
    }
    case "MultiplierFunction": {
      const inner = parseFunction(child(e, "function")?.children[0]) ?? (() => 0);
      const s = Number(text(e, "scale") ?? 1);
      return (x) => s * inner(x);
    }
    case "Sine": {
      const A = Number(text(e, "amplitude") ?? 1), w = Number(text(e, "omega") ?? 1), ph = Number(text(e, "phase") ?? 0), off = Number(text(e, "offset") ?? 0);
      return (x) => A * Math.sin(w * x[0] + ph) + off;
    }
    default: return undefined;
  }
}
/** The function among an element's children (property wrappers like <function> are looked through). */
function functionIn(e: XmlEl | undefined): Fn | undefined {
  if (!e) return undefined;
  for (const c of e.children) {
    const f = parseFunction(c);
    if (f) return f;
    if (c.tag === "function") { const g = functionIn(c); if (g) return g; }
  }
  return undefined;
}

// ---------------------------------------------------------------- model
export interface Coordinate {
  name: string; joint: string; defaultValue: number; range: [number, number]; locked: boolean; clamped: boolean;
  motionType: "rotational" | "translational" | "coupled";
  /** Set when a CoordinateCouplerConstraint drives this coordinate. */
  dependent?: boolean;
}
interface Frame { base: string; X: Xf } // base: body name or "ground"
interface TAxis { coords: string[]; axis: V3; fn?: Fn }
export interface Joint {
  name: string; kind: string; parent: Frame; child: Frame; coords: string[];
  axes?: TAxis[]; // CustomJoint: 3 rotations then 3 translations
  ellipsoidRadii?: V3;
}
export interface Marker { name: string; frame: Frame; location: V3 }
interface PathPt {
  name: string; frame: Frame; kind: "fixed" | "conditional" | "moving";
  location: V3; coord?: string; range?: [number, number];
  fx?: Fn; fy?: Fn; fz?: Fn; cx?: string; cy?: string; cz?: string;
}
export interface WrapObj {
  name: string; kind: string; body: string; pose: Xf; active: boolean;
  radius: number; length: number; wrapSign: number; wrapAxis: number;
}
interface PathWrap { object: WrapObj; range: [number, number] }
export interface Muscle { name: string; kind: string; points: PathPt[]; wraps: PathWrap[]; color?: V3 }
interface Coupler { dependent: string; independents: string[]; fn: Fn; scale: number }
export interface BodyInfo { name: string; mass: number; meshes: { file: string; scale: V3 }[] }
export interface Model {
  name: string; bodies: BodyInfo[]; coordinates: Coordinate[]; joints: Joint[]; markers: Marker[];
  muscles: Muscle[]; couplers: Coupler[]; wrapObjects: WrapObj[];
}

export function parseOsim(src: string): Model {
  const doc = parseXml(src);
  const top = child(doc, "OpenSimDocument") ?? doc;
  const M = child(top, "Model");
  if (!M) throw new Error("no <Model> element");
  const objects = (setTag: string) => child(child(M, setTag), "objects")?.children ?? [];

  const bodyEls = objects("BodySet").filter((e) => e.tag === "Body");
  const bodyNames = new Set(bodyEls.map((b) => b.attrs.name));
  const groundEl = child(M, "Ground");
  const groundName = groundEl?.attrs.name ?? "ground";

  // Every PhysicalOffsetFrame in the file, by name (joint-local first, then global fallback).
  const offsetEls = descend(M, (e) => e.tag === "PhysicalOffsetFrame");
  const frameCache = new Map<XmlEl, Frame>();
  function offsetFrame(e: XmlEl): Frame {
    const hit = frameCache.get(e);
    if (hit) return hit;
    const X: Xf = { R: bodyXYZ(nums(text(e, "orientation"))), p: (nums(text(e, "translation")).concat([0, 0, 0]).slice(0, 3)) as V3 };
    const par = resolveFrame(text(e, "socket_parent") ?? "", e.parent?.parent);
    const f = { base: par.base, X: xmul(par.X, X) };
    frameCache.set(e, f);
    return f;
  }
  function resolveFrame(path: string, scope?: XmlEl): Frame {
    const name = lastSeg(path);
    if (path.trim() === "" || name === "") return { base: "ground", X: XID };
    const isPath = path.includes("/");
    if (!isPath && scope) {
      const local = descend(scope, (e) => e.tag === "PhysicalOffsetFrame" && e.attrs.name === name)[0];
      if (local) return offsetFrame(local);
    }
    if (bodyNames.has(name) && (!isPath || /bodyset\/[^/]+$/.test(path.trim()) || !offsetEls.some((e) => e.attrs.name === name))) return { base: name, X: XID };
    if (name === groundName || name === "ground") return { base: "ground", X: XID };
    const off = offsetEls.find((e) => e.attrs.name === name);
    if (off) return offsetFrame(off);
    if (bodyNames.has(name)) return { base: name, X: XID };
    throw new Error(`cannot resolve frame '${path}'`);
  }

  const bodies: BodyInfo[] = bodyEls.map((b) => ({
    name: b.attrs.name, mass: Number(text(b, "mass") ?? 0),
    meshes: descend(b, (e) => e.tag === "Mesh").map((m) => ({ file: text(m, "mesh_file") ?? "", scale: (nums(text(m, "scale_factors")).concat([1, 1, 1]).slice(0, 3)) as V3 })),
  }));

  // Joints and coordinates
  const coordinates: Coordinate[] = [], joints: Joint[] = [];
  for (const j of objects("JointSet")) {
    if (!child(j, "socket_parent_frame") || !child(j, "socket_child_frame")) continue;
    const coordEls = kids(child(j, "coordinates"), "Coordinate");
    const joint: Joint = {
      name: j.attrs.name, kind: j.tag,
      parent: resolveFrame(text(j, "socket_parent_frame")!, j), child: resolveFrame(text(j, "socket_child_frame")!, j),
      coords: coordEls.map((c) => c.attrs.name),
    };
    const motion = new Map<string, Coordinate["motionType"]>();
    if (j.tag === "CustomJoint") {
      const st = child(j, "SpatialTransform");
      const ax = kids(st, "TransformAxis");
      const byName = (n: string, i: number) => ax.find((a) => a.attrs.name === n) ?? ax[i];
      const order = ["rotation1", "rotation2", "rotation3", "translation1", "translation2", "translation3"];
      joint.axes = order.map((n, i) => {
        const a = byName(n, i);
        const def: V3 = [[1, 0, 0], [0, 1, 0], [0, 0, 1]][i % 3] as V3;
        if (!a) return { coords: [], axis: def };
        const fEl = a.children.find((c) => parseFunction(c) !== undefined) ?? child(a, "function")?.children[0];
        const coords = (text(a, "coordinates") ?? "").split(/\s+/).filter((x) => x.length);
        for (const cn of coords) {
          const lin = fEl?.tag === "LinearFunction" && Math.abs(nums(text(fEl, "coefficients"))[0]) === 1;
          if (lin) motion.set(cn, i < 3 ? "rotational" : "translational");
          else if (!motion.has(cn)) motion.set(cn, "coupled");
        }
        const axis = nums(text(a, "axis"));
        return { coords, axis: (axis.length === 3 ? axis : def) as V3, fn: parseFunction(fEl) };
      });
    } else if (j.tag === "EllipsoidJoint") {
      joint.ellipsoidRadii = (nums(text(j, "radii_x_y_z")).concat([1, 1, 1]).slice(0, 3)) as V3;
    }
    const transIdx: Record<string, number[]> = { SliderJoint: [0], FreeJoint: [3, 4, 5], PlanarJoint: [1, 2], BushingJoint: [3, 4, 5] };
    coordEls.forEach((c, i) => {
      const r = nums(text(c, "range"));
      let mt: Coordinate["motionType"] = "rotational";
      if (j.tag === "CustomJoint") mt = motion.get(c.attrs.name) ?? "coupled";
      else if (transIdx[j.tag]?.includes(i)) mt = "translational";
      coordinates.push({
        name: c.attrs.name, joint: joint.name, defaultValue: Number(text(c, "default_value") ?? 0),
        range: [r[0] ?? -Infinity, r[1] ?? Infinity], locked: bool(text(c, "locked"), false), clamped: bool(text(c, "clamped"), false), motionType: mt,
      });
    });
    joints.push(joint);
  }

  // Coupler constraints
  const couplers: Coupler[] = [];
  for (const c of objects("ConstraintSet")) {
    if (c.tag !== "CoordinateCouplerConstraint") continue;
    if (!bool(text(c, "isEnforced"), true) || bool(text(c, "isDisabled"), false)) continue;
    const fn = functionIn(child(c, "coupled_coordinates_function"));
    const dep = text(c, "dependent_coordinate_name");
    if (!fn || !dep) continue;
    couplers.push({ dependent: dep, independents: (text(c, "independent_coordinate_names") ?? "").split(/\s+/).filter((x) => x.length), fn, scale: Number(text(c, "scale_factor") ?? 1) });
    const co = coordinates.find((x) => x.name === dep);
    if (co) co.dependent = true;
  }

  // Markers
  const markers: Marker[] = objects("MarkerSet").filter((e) => e.tag === "Marker").map((m) => ({
    name: m.attrs.name, frame: resolveFrame(text(m, "socket_parent_frame") ?? "", m), location: (nums(text(m, "location")).concat([0, 0, 0]).slice(0, 3)) as V3,
  }));

  // Wrap objects (on bodies and on ground)
  const wrapObjects: WrapObj[] = [];
  const quad = (q: string | undefined): [number, number] => {
    const s = (q ?? "all").trim().toLowerCase().replace("+", "");
    if (s === "-x") return [0, -1]; if (s === "x") return [0, 1];
    if (s === "-y") return [1, -1]; if (s === "y") return [1, 1];
    if (s === "-z") return [2, -1]; if (s === "z") return [2, 1];
    return [0, 0];
  };
  for (const owner of [...bodyEls, ...(groundEl ? [groundEl] : [])]) {
    const base = owner === groundEl ? "ground" : owner.attrs.name;
    for (const w of child(child(owner, "WrapObjectSet"), "objects")?.children ?? []) {
      const [wrapAxis, wrapSign] = quad(text(w, "quadrant"));
      wrapObjects.push({
        name: w.attrs.name, kind: w.tag, body: base, active: bool(text(w, "active"), true),
        pose: { R: bodyXYZ(nums(text(w, "xyz_body_rotation"))), p: (nums(text(w, "translation")).concat([0, 0, 0]).slice(0, 3)) as V3 },
        radius: Number(text(w, "radius") ?? 1), length: Number(text(w, "length") ?? 1), wrapAxis, wrapSign,
      });
    }
  }

  // Muscles (every force with a GeometryPath whose class is a muscle)
  const muscles: Muscle[] = [];
  for (const f of objects("ForceSet")) {
    if (!/Muscle/.test(f.tag)) continue;
    const gp = child(f, "GeometryPath") ?? descend(f, (e) => e.tag === "GeometryPath")[0];
    if (!gp) continue;
    const points: PathPt[] = [];
    for (const p of child(child(gp, "PathPointSet"), "objects")?.children ?? []) {
      const frame = resolveFrame(text(p, "socket_parent_frame") ?? "", p);
      const location = (nums(text(p, "location")).concat([0, 0, 0]).slice(0, 3)) as V3;
      if (p.tag === "ConditionalPathPoint") {
        const r = nums(text(p, "range"));
        points.push({ name: p.attrs.name, frame, kind: "conditional", location, coord: lastSeg(text(p, "socket_coordinate") ?? ""), range: [r[0], r[1]] });
      } else if (p.tag === "MovingPathPoint") {
        points.push({
          name: p.attrs.name, frame, kind: "moving", location,
          fx: functionIn(child(p, "x_location")), fy: functionIn(child(p, "y_location")), fz: functionIn(child(p, "z_location")),
          cx: lastSeg(text(p, "socket_x_coordinate") ?? ""), cy: lastSeg(text(p, "socket_y_coordinate") ?? ""), cz: lastSeg(text(p, "socket_z_coordinate") ?? ""),
        });
      } else points.push({ name: p.attrs.name, frame, kind: "fixed", location });
    }
    const wraps: PathWrap[] = [];
    for (const w of child(child(gp, "PathWrapSet"), "objects")?.children ?? []) {
      const obj = wrapObjects.find((o) => o.name === text(w, "wrap_object"));
      if (!obj) continue;
      const r = nums(text(w, "range"));
      wraps.push({ object: obj, range: [r[0] ?? -1, r[1] ?? -1] });
    }
    const col = nums(text(child(gp, "Appearance"), "color"));
    muscles.push({ name: f.attrs.name, kind: f.tag, points, wraps, color: col.length === 3 ? (col as V3) : undefined });
  }
  return { name: M.attrs.name ?? "model", bodies, coordinates, joints, markers, muscles, couplers, wrapObjects };
}

// ---------------------------------------------------------------- kinematics
export interface PoseOptions {
  /** Values given for locked coordinates are ignored, as OpenSim's Coordinate::setValue does. Default true. */
  respectLocks?: boolean;
}

/** Full coordinate values for a pose: defaults, then the given values, then coupler constraints. */
export function resolveCoordinates(model: Model, pose: Record<string, number>, opt: PoseOptions = {}): Record<string, number> {
  const q: Record<string, number> = {};
  for (const c of model.coordinates) q[c.name] = c.defaultValue;
  for (const c of model.coordinates) {
    const v = pose[c.name];
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    if (c.dependent) continue;
    if (c.locked && opt.respectLocks !== false) continue;
    q[c.name] = v;
  }
  for (let pass = 0; pass < 3; pass++) for (const k of model.couplers) q[k.dependent] = k.scale * k.fn(k.independents.map((n) => q[n] ?? 0));
  return q;
}

function jointTransform(j: Joint, q: Record<string, number>): Xf {
  const v = (i: number) => q[j.coords[i]] ?? 0;
  switch (j.kind) {
    case "CustomJoint": {
      const a = j.axes!;
      const val = (t: TAxis) => t.fn ? t.fn(t.coords.map((n) => q[n] ?? 0)) : 0;
      let R = I3;
      for (let i = 0; i < 3; i++) { const ang = val(a[i]); if (ang !== 0) R = mmul(R, axisAngle(a[i].axis, ang)); }
      let p: V3 = [0, 0, 0];
      for (let i = 3; i < 6; i++) { const t = val(a[i]); if (t !== 0) { const l = norm(a[i].axis) || 1; p = add(p, scl(a[i].axis, t / l)); } }
      return { R, p };
    }
    case "PinJoint": return { R: axisAngle([0, 0, 1], v(0)), p: [0, 0, 0] };
    case "UniversalJoint": return { R: mmul(axisAngle([1, 0, 0], v(0)), axisAngle([0, 1, 0], v(1))), p: [0, 0, 0] };
    case "BallJoint": case "GimbalJoint": return { R: bodyXYZ([v(0), v(1), v(2)]), p: [0, 0, 0] };
    case "SliderJoint": return { R: I3, p: [v(0), 0, 0] };
    case "FreeJoint": case "BushingJoint": return { R: bodyXYZ([v(0), v(1), v(2)]), p: [v(3), v(4), v(5)] };
    case "PlanarJoint": return { R: axisAngle([0, 0, 1], v(0)), p: [v(1), v(2), 0] };
    case "EllipsoidJoint": {
      const R = bodyXYZ([v(0), v(1), v(2)]), r = j.ellipsoidRadii ?? [1, 1, 1];
      const n = mv(R, [0, 0, 1]);
      return { R, p: [r[0] * n[0], r[1] * n[1], r[2] * n[2]] };
    }
    default: return XID; // WeldJoint and anything unknown
  }
}

export interface Posed {
  q: Record<string, number>;
  bodies: Map<string, Xf>; // body-to-ground, "ground" included
}

export function poseModel(model: Model, pose: Record<string, number>, opt: PoseOptions = {}): Posed {
  const q = resolveCoordinates(model, pose, opt);
  const bodies = new Map<string, Xf>([["ground", XID]]);
  const byChild = new Map<string, Joint>();
  for (const j of model.joints) if (!byChild.has(j.child.base)) byChild.set(j.child.base, j);
  const busy = new Set<string>();
  const solve = (name: string): Xf => {
    const hit = bodies.get(name);
    if (hit) return hit;
    const j = byChild.get(name);
    if (!j || busy.has(name)) { bodies.set(name, XID); return XID; }
    busy.add(name);
    const XGP = xmul(solve(j.parent.base), j.parent.X);
    const X = xmul(xmul(XGP, jointTransform(j, q)), xinv(j.child.X));
    bodies.set(name, X);
    return X;
  };
  for (const b of model.bodies) solve(b.name);
  return { q, bodies };
}

export const frameInGround = (posed: Posed, f: Frame): Xf => xmul(posed.bodies.get(f.base) ?? XID, f.X);
export function markerPositions(model: Model, posed: Posed): Record<string, V3> {
  const out: Record<string, V3> = {};
  for (const m of model.markers) out[m.name] = xapply(frameInGround(posed, m.frame), m.location);
  return out;
}

// ---------------------------------------------------------------- cylinder wrapping (port of OpenSim WrapCylinder)
const NO_WRAP = 0, INSIDE_RADIUS = -1, WRAPPED = 1, MANDATORY_WRAP = 2;
const P0: V3 = [0, 0, -1], DN: V3 = [0, 0, 1];
const dsign = (a: number) => a >= 0 ? 1 : -1;
const EPS = 2.220446049250313e-16;
function normOrZero(v: V3): [V3, number] { const m = norm(v); return m < EPS ? [[0, 0, 0], m] : [scl(v, 1 / m), m]; }
const unit = (v: V3): V3 => normOrZero(v)[0];
const d2 = (a: V3, b: V3) => { const d = sub(a, b); return dot(d, d); };
function distSqPointToLine(pt: V3, linePt: V3, dir: V3): number {
  const pl = sub(linePt, pt), n = scl(dir, 1 / norm(dir));
  const d = sub(pl, scl(n, dot(pl, n)));
  return dot(d, d);
}
function closestOnLine(pt: V3, linePt: V3, line: V3): [V3, number] {
  const [v1, mag] = normOrZero(sub(pt, linePt));
  const [v2, mag2] = normOrZero(line);
  const t = dot(v1, v2) * mag;
  return [add(linePt, scl(v2, t)), t / mag2];
}
const det3 = (m: number[]) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
function intersectLines(p1: V3, p2: V3, p3: V3, p4: V3): { ok: boolean; pInt1: V3; s: number; pInt2: V3; t: number } {
  const [vec1, mag1] = normOrZero(sub(p2, p1));
  const [vec2, mag2] = normOrZero(sub(p4, p3));
  const cp = cross(vec1, vec2), denom = dot(cp, cp);
  if (Math.abs(denom) <= ROUNDOFF) return { ok: false, pInt1: [NaN, NaN, NaN], s: NaN, pInt2: [NaN, NaN, NaN], t: NaN };
  const r0 = sub(p3, p1);
  let t = det3([...r0, ...vec1, ...cp]) / denom;
  const pInt2 = add(p3, scl(vec2, t));
  let s = det3([...r0, ...vec2, ...cp]) / denom;
  const pInt1 = add(p1, scl(vec1, s));
  s /= mag1; t /= mag2;
  return { ok: true, pInt1, s, pInt2, t };
}
const LINE_EPS = 0.00001;
function intersectSegPlane(pt1: V3, pt2: V3, plane: V3, d: number): V3 | undefined {
  const vec = sub(pt2, pt1), dp = dot(vec, plane);
  if (!(Math.abs(dp) >= LINE_EPS)) return undefined;
  const t = (-d - dot(plane, pt1)) / dp;
  if (t < -LINE_EPS || t > 1 + LINE_EPS) return undefined;
  return add(pt1, scl(vec, t));
}
const TANGENCY = 0.1 * Math.PI / 180, MAX_ITER = 100;

interface WrapResult { code: number; r1: V3; r2: V3; length: number }

/** One straight segment (aPoint1 -> aPoint2, in the cylinder's own frame) against the cylinder. */
function wrapCylinderLine(w: WrapObj, aPoint1: V3, aPoint2: V3, singleWrap: boolean): WrapResult {
  const radius = w.radius, r2 = radius * radius, wrapSign = w.wrapSign, ax = w.wrapAxis;
  const res: WrapResult = { code: WRAPPED, r1: [0, 0, 0], r2: [0, 0, 0], length: 0 };
  const constrained = wrapSign !== 0;
  let farSide = false, longWrap = false;
  if (distSqPointToLine(aPoint1, P0, DN) < r2 || distSqPointToLine(aPoint2, P0, DN) < r2) { res.code = INSIDE_RADIUS; return res; }
  const cylStart: V3 = [0, 0, -0.5 * w.length], cylEnd: V3 = [0, 0, 0.5 * w.length];
  const il = intersectLines(aPoint1, aPoint2, cylStart, cylEnd);
  const near12 = il.pInt1, near00 = il.pInt2, t12 = il.s;
  const hits = d2(near12, near00) < r2 && t12 > 0 && t12 < 1;
  if (!constrained) {
    if (hits) res.code = MANDATORY_WRAP; else { res.code = NO_WRAP; return res; }
  }
  const p11 = closestOnLine(aPoint1, P0, DN)[0], p22 = closestOnLine(aPoint2, P0, DN)[0];
  const cand = (pt: V3, pax: V3): [V3, V3, number] => {
    const [vv, pd] = normOrZero(sub(pt, pax));
    const sinTheta = radius / pd;
    let dd = radius * sinTheta;
    const pp = add(pax, scl(vv, dd));
    dd = Math.sqrt(r2 - dd * dd);
    const uu = cross(DN, vv);
    return [add(pp, scl(uu, dd)), sub(pp, scl(uu, dd)), pd];
  };
  const [r1a, r1b, p11d] = cand(aPoint1, p11);
  const [r2a, r2b, p22d] = cand(aPoint2, p22);
  if (constrained) {
    if (dsign(aPoint1[ax]) === wrapSign || dsign(aPoint2[ax]) === wrapSign) {
      if (hits) res.code = MANDATORY_WRAP;
      else if (dsign(aPoint1[ax]) !== dsign(aPoint2[ax]) && dsign(near12[ax]) !== wrapSign) res.code = WRAPPED;
      else { res.code = NO_WRAP; return res; }
    }
    const r1am = sub(r1a, p11), r1bm = sub(r1b, p11), r2am = sub(r2a, p22), r2bm = sub(r2b, p22);
    const alpha = Math.acos(dot(r1am, r2bm) / (norm(r1am) * norm(r2bm)));
    const beta = Math.acos(dot(r1bm, r2am) / (norm(r1bm) * norm(r2am)));
    const on = (v: V3) => dsign(v[ax]) === wrapSign;
    const useA = () => { res.r1 = r1a; res.r2 = r2b; farSide = alpha > beta; };
    const useB = () => { res.r1 = r1b; res.r2 = r2a; farSide = !(alpha > beta); };
    if (on(r1a) && on(r1b)) { if (on(r2a)) useB(); else useA(); }
    else if (on(r1a) && !on(r1b)) useA();
    else if (!on(r1a) && on(r1b)) useB();
    else {
      if (on(r2a)) useB();
      else if (on(r2b)) useA();
      else if (alpha > beta) { res.r1 = r1a; res.r2 = r2b; farSide = true; }
      else { res.r1 = r1b; res.r2 = r2a; farSide = true; }
    }
    const sumMusc = add(sub(res.r1, aPoint1), sub(res.r2, aPoint2));
    const sumR = add(sub(res.r1, p11), sub(res.r2, p22));
    if (dot(sumR, sumMusc) < 0) longWrap = true;
  } else {
    const r1am = unit(sub(r1a, p11)), r1bm = unit(sub(r1b, p11)), r2am = unit(sub(r2a, p22)), r2bm = unit(sub(r2b, p22));
    const dot1 = dot(r1am, r2am), dot2 = dot(r1am, r2bm), dot3 = dot(r1bm, r2am), dot4 = dot(r1bm, r2bm);
    if (dot1 > dot2 && dot1 > dot3 && dot1 > dot4) { res.r1 = r1a; res.r2 = r2a; }
    else if (dot2 > dot3 && dot2 > dot4) { res.r1 = r1a; res.r2 = r2b; }
    else if (dot3 > dot4) { res.r1 = r1b; res.r2 = r2a; }
    else { res.r1 = r1b; res.r2 = r2b; }
  }
  // apex edge
  let t = p11d / (p11d + p22d);
  const mpt = add(aPoint1, scl(sub(aPoint2, aPoint1), t));
  const axispt = closestOnLine(mpt, P0, DN)[0];
  const l1 = unit(sub(aPoint1, axispt)), l2 = unit(sub(aPoint2, axispt));
  let pn = cross(l1, l2); pn = scl(pn, 1 / norm(pn));
  const vert1 = unit(cross(DN, pn)), vert2 = unit(cross(pn, DN));
  const apex1 = add(axispt, scl(vert1, radius)), apex2 = add(axispt, scl(vert2, radius));
  const dist1 = d2(mpt, apex1), dist2 = d2(mpt, apex2);
  const apex = farSide ? (dist1 < dist2 ? apex2 : apex1) : (dist1 < dist2 ? apex1 : apex2);
  const uu = unit(sub(aPoint1, apex)), vv = unit(sub(aPoint2, apex));
  pn = cross(uu, vv); pn = scl(pn, 1 / norm(pn));
  const d = -dot(aPoint1, pn);
  const r1p = intersectSegPlane(sub(res.r1, scl(DN, 10)), add(res.r1, scl(DN, 10)), pn, d);
  const r2p = intersectSegPlane(sub(res.r2, scl(DN, 10)), add(res.r2, scl(DN, 10)), pn, d);
  if (r1p) {
    const c = closestOnLine(r1p, p11, p22)[0]; // sic: OpenSim passes p22 as the line direction
    if (d2(c, p22) < d2(p11, p22)) res.r1 = r1p;
  }
  if (r2p) {
    const c = closestOnLine(r2p, p11, p22)[0];
    if (d2(c, p11) < d2(p22, p11)) res.r2 = r2p;
  }
  const halfL = w.length / 2;
  if ((res.r1[2] < -halfL || res.r1[2] > halfL) && (res.r2[2] < -halfL || res.r2[2] > halfL)) { res.code = NO_WRAP; return res; }
  makeSpiralPath(radius, aPoint1, aPoint2, longWrap, res, singleWrap);
  return res;
}

function makeSpiralPath(radius: number, aPoint1: V3, aPoint2: V3, farSide: boolean, res: WrapResult, singleWrap: boolean) {
  const sense = farSide ? -1 : 1;
  let iterations = 0;
  for (;;) {
    const r1a = closestOnLine(res.r1, P0, DN)[0], r2a = closestOnLine(res.r2, P0, DN)[0];
    const axial = dot(sub(r2a, r1a), DN);
    const uu = sub(res.r1, r1a), vv = sub(res.r2, r2a);
    let theta = Math.atan2(dot(cross(uu, vv), DN), dot(uu, vv));
    if (farSide) theta = 2 * Math.PI - theta;
    const x = radius * theta, y = axial;
    res.length = Math.sqrt(x * x + y * y);
    if (singleWrap) return;
    // As in OpenSim, the spiral point reads the current r1, so the r2 test sees an r1 that was just adjusted.
    const spiral = (tt: number): V3 => add(mv(axisAngle(DN, sense * tt * theta), res.r1), scl(DN, tt * axial));
    let nseg = Math.trunc(res.length / 0.002);
    if (!(nseg >= 1)) nseg = 1;
    if (nseg < 2 || iterations >= MAX_ITER) return;
    const tt = 1 / nseg;
    const a1 = adjustTangent(aPoint1, res.r1, spiral(tt));
    if (a1) res.r1 = a1;
    const a2 = adjustTangent(aPoint2, res.r2, spiral(1 - tt));
    if (a2) res.r2 = a2;
    if (!a1 && !a2) return;
    iterations++;
  }
}
function adjustTangent(pt1: V3, r1: V3, w1: V3): V3 | undefined {
  const pr = unit(sub(r1, pt1)), rw = unit(sub(w1, r1));
  const alpha = Math.acos(dot(pr, DN)), omega = Math.acos(dot(rw, DN));
  if (Math.abs(alpha - omega) > TANGENCY) {
    const p1a = closestOnLine(pt1, r1, DN)[0], w1a = closestOnLine(w1, r1, DN)[0];
    const il = intersectLines(pt1, w1, p1a, w1a);
    if (!il.ok) return undefined;
    return add(r1, scl(sub(il.pInt2, r1), 1.5));
  }
  return undefined;
}

// ---------------------------------------------------------------- muscle paths
// `ground` is what OpenSim's length sum sees; `fresh` is the point's true current ground position. They differ
// for wrap points after the first multi-wrap iteration: OpenSim caches a PathWrapPoint's ground location per state
// (Point's location cache) and does not refresh it when later iterations move the point, while the wrap geometry
// itself (and the wrap arc length) use the moved point. Reproduced here so lengths agree with OpenSim.
interface CurPt { src?: PathPt; wrap?: number; body: string; loc: V3; ground: V3; fresh: V3; wrapLength?: number }
export interface MusclePath { length: number; points: V3[] }

/** The current path of a muscle (ground-frame points, wrap points included) and its length. */
export function musclePath(model: Model, posed: Posed, mu: Muscle, opt: { adjustTangents?: boolean; exact?: boolean } = {}): MusclePath {
  const q = posed.q;
  const X = (body: string) => posed.bodies.get(body) ?? XID;
  const isActive = (p: PathPt) => p.kind !== "conditional" || (p.coord !== undefined && p.coord in q && q[p.coord] >= p.range![0] - 1e-5 && q[p.coord] <= p.range![1] + 1e-5);
  const location = (p: PathPt): V3 => p.kind === "moving"
    ? [p.fx ? p.fx([q[p.cx!] ?? 0]) : p.location[0], p.fy ? p.fy([q[p.cy!] ?? 0]) : p.location[1], p.fz ? p.fz([q[p.cz!] ?? 0]) : p.location[2]]
    : p.location;
  const mk = (p: PathPt): CurPt => { const loc = xapply(p.frame.X, location(p)); const g = xapply(X(p.frame.base), loc); return { src: p, body: p.frame.base, loc, ground: g, fresh: g }; };
  const all = mu.points.map((p) => ({ p, active: isActive(p) }));
  const path: CurPt[] = all.filter((a) => a.active).map((a) => mk(a.p));
  const pathLength = () => {
    let L = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      if (a.wrap !== undefined && b.wrap !== undefined && a.wrap === b.wrap) L += b.wrapLength ?? 0;
      else L += dist(a.ground, b.ground);
    }
    return L;
  };
  const nW = mu.wraps.length;
  if (nW > 0 && path.length > 0) wrapLoop();
  return { length: path.length ? pathLength() : 0, points: path.map((p) => p.fresh) };

  function wrapLoop() {
    const order = mu.wraps.map((_, i) => i), result = new Array(nW).fill(0);
    const frozen: ([V3, V3] | undefined)[] = new Array(nW).fill(undefined);
    const maxIter = nW < 2 ? 1 : 8;
    const single = nW === 1 && opt.adjustTangents !== true;
    let last = Infinity;
    const removeWrap = (wi: number) => { const j = path.findIndex((p) => p.wrap === wi); if (j >= 0) path.splice(j, 2); };
    for (let kk = 0; kk < maxIter; kk++) {
      for (let i = 0; i < nW; i++) {
        result[i] = 0;
        const wi = order[i], ws = mu.wraps[wi], wo = ws.object;
        let best: { r: WrapResult; end: number } | undefined, minChange = Infinity;
        removeWrap(wi);
        if (!wo.active || wo.kind !== "WrapCylinder") continue;
        const wrapStart = ws.range[0] < 1 ? 0 : ws.range[0] - 1;
        const wrapEnd = ws.range[1] < 1 ? all.length - 1 : Math.min(ws.range[1] - 1, all.length - 1);
        let jf = wrapStart; for (; jf <= wrapEnd; jf++) if (all[jf].active) break;
        if (jf > wrapEnd) return;
        let jr = wrapEnd; for (; jr >= wrapStart; jr--) if (all[jr].active) break;
        if (jr < wrapStart) return;
        const start = path.findIndex((p) => p.src === all[jf].p), end = path.findIndex((p) => p.src === all[jr].p);
        if (start < 0 || end < 0) return;
        const XGW = xmul(X(wo.body), wo.pose), XWG = xinv(XGW);
        for (let a = start; a < end; a++) {
          const A = path[a], B = path[a + 1];
          if (A.wrap !== undefined && B.wrap !== undefined && mu.wraps[A.wrap].object === mu.wraps[B.wrap].object) continue;
          const pt1 = xapply(XWG, A.fresh), pt2 = xapply(XWG, B.fresh);
          const wr = wrapCylinderLine(wo, pt1, pt2, single);
          result[i] = wr.code;
          if (wr.code === MANDATORY_WRAP) { best = { r: wr, end: a + 1 }; break; }
          if (wr.code === WRAPPED) {
            const change = dist(A.ground, xapply(XGW, wr.r1)) + wr.length + dist(B.ground, xapply(XGW, wr.r2)) - dist(A.ground, B.ground);
            if (change < minChange) { best = { r: wr, end: a + 1 }; minChange = change; }
          }
        }
        if (best) {
          const g1 = xapply(XGW, best.r.r1), g2 = xapply(XGW, best.r.r2);
          const fz = opt.exact ? undefined : (frozen[wi] ??= [g1, g2]);
          path.splice(best.end, 0,
            { wrap: wi, body: wo.body, loc: xapply(wo.pose, best.r.r1), ground: fz ? fz[0] : g1, fresh: g1, wrapLength: 0 },
            { wrap: wi, body: wo.body, loc: xapply(wo.pose, best.r.r2), ground: fz ? fz[1] : g2, fresh: g2, wrapLength: best.r.length });
        }
      }
      const L = pathLength();
      if (Math.abs(L - last) < 0.0005) break;
      last = L;
      if (kk === 0 && nW > 1 && result[0] === NO_WRAP && result[1] === INSIDE_RADIUS) {
        order[0] = 1; order[1] = 0;
        removeWrap(0);
      }
    }
  }
}

export function muscleLengths(model: Model, posed: Posed): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of model.muscles) out[m.name] = musclePath(model, posed, m).length;
  return out;
}

// ---------------------------------------------------------------- the pose command
const rows = (m: M3) => [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]];
export function poseOutput(model: Model, pose: Record<string, number>, opt: PoseOptions = {}) {
  const posed = poseModel(model, pose, opt);
  const bodies: Record<string, { p: V3; R: number[][] }> = {};
  for (const b of model.bodies) { const X = posed.bodies.get(b.name)!; bodies[b.name] = { p: X.p, R: rows(X.R) }; }
  return { bodies, markers: markerPositions(model, posed), muscles: muscleLengths(model, posed), coordinates: posed.q };
}
