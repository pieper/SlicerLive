// Native OpenSim 4 (.osim) reader and forward kinematics: bodies, markers and muscle-tendon
// path lengths for a pose given as independent coordinate values. No OpenSim at run time.
// Wrapping (WrapCylinder etc.) is not implemented; muscles with wrap objects get their
// unwrapped path length, and are reported in `wrapped`.

// ---------- minimal XML ----------

export interface XNode {
  tag: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
}

export function parseXml(src: string): XNode {
  src = src.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "");
  const root: XNode = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack: XNode[] = [root];
  const re = /<(\/?)([A-Za-z_][\w.\-:]*)((?:\s+[^\s=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m[5] !== undefined) {
      stack[stack.length - 1].text += m[5];
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2];
    if (closing) {
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    const ar = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    while ((a = ar.exec(m[3] ?? ""))) attrs[a[1]] = a[2] ?? a[3] ?? "";
    const node: XNode = { tag, attrs, children: [], text: "" };
    stack[stack.length - 1].children.push(node);
    if (m[4] !== "/") stack.push(node);
  }
  return root;
}

function kids(n: XNode | undefined, tag: string): XNode[] {
  return n ? n.children.filter((c) => c.tag === tag) : [];
}
function kid(n: XNode | undefined, tag: string): XNode | undefined {
  return kids(n, tag)[0];
}
function nums(s: string | undefined): number[] {
  return (s ?? "").trim().split(/\s+/).filter((x) => x.length > 0).map(Number);
}
function lastSeg(path: string): string {
  const parts = path.trim().split("/").filter((x) => x.length > 0);
  return parts.length ? parts[parts.length - 1] : "";
}
function textOf(n: XNode | undefined): string {
  return n ? n.text.trim() : "";
}

// ---------- small linear algebra (3x3 row-major, rigid transforms) ----------

export type Mat3 = number[]; // 9 numbers, row-major
export interface Xf {
  R: Mat3;
  p: [number, number, number];
}

const I3 = (): Mat3 => [1, 0, 0, 0, 1, 0, 0, 0, 1];
const ID = (): Xf => ({ R: I3(), p: [0, 0, 0] });

function mm(a: Mat3, b: Mat3): Mat3 {
  const o = new Array(9).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      o[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return o;
}
function mv(a: Mat3, v: number[]): [number, number, number] {
  return [
    a[0] * v[0] + a[1] * v[1] + a[2] * v[2],
    a[3] * v[0] + a[4] * v[1] + a[5] * v[2],
    a[6] * v[0] + a[7] * v[1] + a[8] * v[2],
  ];
}
function rotAxis(axis: number[], ang: number): Mat3 {
  const n = Math.hypot(axis[0], axis[1], axis[2]);
  const [x, y, z] = [axis[0] / n, axis[1] / n, axis[2] / n];
  const c = Math.cos(ang), s = Math.sin(ang), t = 1 - c;
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ];
}
function compose(a: Xf, b: Xf): Xf {
  const p = mv(a.R, b.p);
  return { R: mm(a.R, b.R), p: [p[0] + a.p[0], p[1] + a.p[1], p[2] + a.p[2]] };
}
function inverse(a: Xf): Xf {
  const Rt: Mat3 = [a.R[0], a.R[3], a.R[6], a.R[1], a.R[4], a.R[7], a.R[2], a.R[5], a.R[8]];
  const q = mv(Rt, a.p);
  return { R: Rt, p: [-q[0], -q[1], -q[2]] };
}
function applyPt(a: Xf, v: number[]): [number, number, number] {
  const r = mv(a.R, v);
  return [r[0] + a.p[0], r[1] + a.p[1], r[2] + a.p[2]];
}

// ---------- functions (OpenSim Function elements) ----------

export type Fn = (x: number) => number;

// SimmSpline as OpenSim evaluates it: cubic spline with not-a-knot end conditions inside the
// knot range (matches OpenSim to ~1e-9), linear extrapolation outside it.
function simmSpline(xs: number[], ys: number[]): Fn {
  const n = xs.length;
  if (n === 1) return () => ys[0];
  if (n === 2) {
    const s = (ys[1] - ys[0]) / (xs[1] - xs[0]);
    return (x) => ys[0] + s * (x - xs[0]);
  }
  // second derivatives M solve a dense system (n is small)
  const h = (i: number) => xs[i + 1] - xs[i];
  const A: number[][] = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  const rowNotAKnotStart = A[0], rowNotAKnotEnd = A[n - 1];
  if (n === 3) {
    // parabola through three points: natural conditions
    rowNotAKnotStart[0] = 1; rowNotAKnotEnd[n - 1] = 1;
  } else {
    rowNotAKnotStart[0] = h(1); rowNotAKnotStart[1] = -(h(0) + h(1)); rowNotAKnotStart[2] = h(0);
    rowNotAKnotEnd[n - 3] = h(n - 2); rowNotAKnotEnd[n - 2] = -(h(n - 3) + h(n - 2)); rowNotAKnotEnd[n - 1] = h(n - 3);
  }
  for (let i = 1; i < n - 1; i++) {
    A[i][i - 1] = h(i - 1);
    A[i][i] = 2 * (h(i - 1) + h(i));
    A[i][i + 1] = h(i);
    A[i][n] = 6 * ((ys[i + 1] - ys[i]) / h(i) - (ys[i] - ys[i - 1]) / h(i - 1));
  }
  // Gaussian elimination with partial pivoting
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      if (f !== 0) for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k];
    }
  }
  const M = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = A[r][n];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * M[k];
    M[r] = s / A[r][r];
  }
  const seg = (i: number, x: number) => {
    const hi = h(i);
    const a = (xs[i + 1] - x) / hi, b = (x - xs[i]) / hi;
    return a * ys[i] + b * ys[i + 1] + ((a * a * a - a) * M[i] + (b * b * b - b) * M[i + 1]) * (hi * hi) / 6;
  };
  const slope = (i: number, x: number) => {
    const hi = h(i);
    const a = (xs[i + 1] - x) / hi, b = (x - xs[i]) / hi;
    return (ys[i + 1] - ys[i]) / hi + ((3 * b * b - 1) * M[i + 1] - (3 * a * a - 1) * M[i]) * hi / 6;
  };
  return (x: number) => {
    if (x <= xs[0]) return ys[0] + slope(0, xs[0]) * (x - xs[0]);
    if (x >= xs[n - 1]) return ys[n - 1] + slope(n - 2, xs[n - 1]) * (x - xs[n - 1]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const k = (hi + lo) >> 1;
      if (xs[k] > x) hi = k; else lo = k;
    }
    return seg(lo, x);
  };
}

/** Build a function from an OpenSim Function element (Constant, LinearFunction, SimmSpline, MultiplierFunction). */
export function makeFn(el: XNode | undefined): Fn {
  if (!el) return () => 0;
  switch (el.tag) {
    case "Constant": {
      const v = Number(textOf(kid(el, "value")) || 0);
      return () => v;
    }
    case "LinearFunction": {
      const [a, b] = nums(textOf(kid(el, "coefficients")));
      return (x) => a * x + b;
    }
    case "SimmSpline":
    case "NaturalCubicSpline": {
      return simmSpline(nums(textOf(kid(el, "x"))), nums(textOf(kid(el, "y"))));
    }
    case "MultiplierFunction": {
      const body = makeFn(kid(el, "function")?.children[0]);
      const s = Number(textOf(kid(el, "scale")) || 1);
      return (x) => s * body(x);
    }
    default:
      throw new Error(`unsupported function ${el.tag}`);
  }
}

// ---------- model ----------
// Frames are scoped: an offset frame belongs to the joint that declares it, and joint sockets
// name it relatively. Everything is keyed by full path: "/ground", "/bodyset/<body>",
// "/jointset/<joint>/<frame>".

export interface Coordinate {
  name: string;
  default: number;
  /** A locked coordinate keeps its default: OpenSim ignores setValue on it. */
  locked: boolean;
  min: number;
  max: number;
}
interface FrameDef {
  parent: string; // key of the body or frame it sits on
  X: Xf; // this frame in its parent
}
interface Axis {
  coords: string[];
  axis: number[];
  fn: Fn;
}
interface JointDef {
  name: string;
  type: string;
  parentKey: string;
  childKey: string;
  coords: string[];
  axes: Axis[];
}
interface Coupler {
  dependent: string;
  independent: string[];
  fn: Fn;
  scale: number;
}
interface PathPt {
  kind: "fixed" | "cond" | "moving";
  frame: string;
  loc: number[];
  coord?: string;
  range?: [number, number];
  fx?: Fn;
  fy?: Fn;
  fz?: Fn;
  cx?: string;
  cy?: string;
  cz?: string;
}
export interface MuscleDef {
  name: string;
  points: PathPt[];
  wrapObjects: number;
}
export interface MarkerDef {
  name: string;
  frame: string;
  loc: number[];
}

function offsetXf(e: XNode): Xf {
  const t = nums(textOf(kid(e, "translation")));
  const o = nums(textOf(kid(e, "orientation")));
  // OpenSim orientation: body-fixed X, Y, Z Euler angles, R = Rx * Ry * Rz.
  const R = mm(mm(rotAxis([1, 0, 0], o[0] ?? 0), rotAxis([0, 1, 0], o[1] ?? 0)), rotAxis([0, 0, 1], o[2] ?? 0));
  return { R, p: [t[0] ?? 0, t[1] ?? 0, t[2] ?? 0] };
}

function setObjects(model: XNode, setTag: string): XNode[] {
  const set = kid(model, setTag);
  if (!set) return [];
  const objs = kid(set, "objects");
  return objs ? objs.children : set.children;
}

function findAll(n: XNode, tag: string, out: XNode[] = []): XNode[] {
  for (const c of n.children) {
    if (c.tag === tag) out.push(c);
    findAll(c, tag, out);
  }
  return out;
}

const bodyKey = (name: string) => "/bodyset/" + name;
const ground = "/ground";

export class Musculoskeletal {
  coords = new Map<string, Coordinate>();
  bodies: string[] = []; // body names
  frames = new Map<string, FrameDef>(); // by full-path key
  joints: JointDef[] = [];
  jointByBody = new Map<string, JointDef>(); // body name -> joint that places it
  couplers: Coupler[] = [];
  markers: MarkerDef[] = [];
  muscles: MuscleDef[] = [];

  constructor(xml: string) {
    const doc = parseXml(xml);
    const model = findAll(doc, "Model")[0] ?? doc;
    for (const b of setObjects(model, "BodySet")) if (b.tag === "Body") this.bodies.push(b.attrs.name);

    // Resolve a socket path. Relative names belong to the given joint.
    const resolve = (text: string, joint?: string): string => {
      const t = text.trim();
      if (t === "" || t === "..") return ground;
      if (t.startsWith("/")) return t.replace(/\/+$/, "");
      if (joint) return `/jointset/${joint}/${t}`;
      return this.bodies.includes(t) ? bodyKey(t) : t;
    };

    for (const j of setObjects(model, "JointSet")) {
      const jointName = j.attrs.name;
      for (const f of findAll(j, "PhysicalOffsetFrame")) {
        this.frames.set(`/jointset/${jointName}/${f.attrs.name}`, {
          parent: resolve(textOf(kid(f, "socket_parent")), jointName),
          X: offsetXf(f),
        });
      }
      const coords: string[] = [];
      const cl = kid(j, "coordinates");
      for (const c of cl ? findAll(cl, "Coordinate") : []) {
        coords.push(c.attrs.name);
        const rg = nums(textOf(kid(c, "range")));
        this.coords.set(c.attrs.name, {
          name: c.attrs.name,
          default: Number(textOf(kid(c, "default_value")) || 0),
          locked: textOf(kid(c, "locked")) === "true",
          min: rg[0] ?? -Infinity,
          max: rg[1] ?? Infinity,
        });
      }
      const axes: Axis[] = [];
      const st = kid(j, "SpatialTransform");
      if (st) {
        for (const ax of kids(st, "TransformAxis")) {
          const fnEl = ax.children.find((c) => c.tag !== "coordinates" && c.tag !== "axis");
          axes.push({
            coords: textOf(kid(ax, "coordinates")).split(/\s+/).filter(Boolean).map(lastSeg),
            axis: nums(textOf(kid(ax, "axis"))),
            fn: makeFn(fnEl),
          });
        }
      }
      const jd: JointDef = {
        name: jointName,
        type: j.tag,
        parentKey: resolve(textOf(kid(j, "socket_parent_frame")), jointName),
        childKey: resolve(textOf(kid(j, "socket_child_frame")), jointName),
        coords,
        axes,
      };
      this.joints.push(jd);
      // the body a joint places is the one its child frame sits on
      const childFrame = this.frames.get(jd.childKey);
      const childBody = childFrame ? childFrame.parent : jd.childKey;
      this.jointByBody.set(childBody.replace("/bodyset/", ""), jd);
    }

    for (const c of setObjects(model, "ConstraintSet")) {
      if (c.tag !== "CoordinateCouplerConstraint") continue;
      this.couplers.push({
        dependent: lastSeg(textOf(kid(c, "dependent_coordinate_name"))),
        independent: textOf(kid(c, "independent_coordinate_names")).split(/\s+/).filter(Boolean).map(lastSeg),
        fn: makeFn(kid(c, "coupled_coordinates_function")?.children[0]),
        scale: Number(textOf(kid(c, "scale_factor")) || 1),
      });
    }

    for (const m of setObjects(model, "MarkerSet")) {
      if (m.tag !== "Marker") continue;
      this.markers.push({ name: m.attrs.name, frame: resolve(textOf(kid(m, "socket_parent_frame"))), loc: nums(textOf(kid(m, "location"))) });
    }

    for (const m of setObjects(model, "ForceSet")) {
      const pps = findAll(m, "PathPointSet")[0];
      if (!pps) continue;
      const points: PathPt[] = [];
      for (const p of kid(pps, "objects")?.children ?? []) {
        const frame = resolve(textOf(kid(p, "socket_parent_frame")));
        if (p.tag === "PathPoint") {
          points.push({ kind: "fixed", frame, loc: nums(textOf(kid(p, "location"))) });
        } else if (p.tag === "ConditionalPathPoint") {
          const r = nums(textOf(kid(p, "range")));
          points.push({ kind: "cond", frame, loc: nums(textOf(kid(p, "location"))), coord: lastSeg(textOf(kid(p, "socket_coordinate"))), range: [r[0], r[1]] });
        } else if (p.tag === "MovingPathPoint") {
          points.push({
            kind: "moving",
            frame,
            loc: [0, 0, 0],
            fx: makeFn(kid(p, "x_location")?.children[0]),
            fy: makeFn(kid(p, "y_location")?.children[0]),
            fz: makeFn(kid(p, "z_location")?.children[0]),
            cx: lastSeg(textOf(kid(p, "socket_x_coordinate"))),
            cy: lastSeg(textOf(kid(p, "socket_y_coordinate"))),
            cz: lastSeg(textOf(kid(p, "socket_z_coordinate"))),
          });
        } else throw new Error(`unsupported path point ${p.tag}`);
      }
      this.muscles.push({ name: m.attrs.name, points, wrapObjects: findAll(m, "PathWrap").length });
    }
  }

  /** Independent coordinate values in, every coordinate value out (dependent ones from couplers). */
  coordValues(pose: Record<string, number>): Map<string, number> {
    const q = new Map<string, number>();
    const dep = new Set(this.couplers.map((c) => c.dependent));
    for (const [name, c] of this.coords) if (!dep.has(name)) q.set(name, !c.locked && pose[name] !== undefined ? pose[name] : c.default);
    for (const c of this.couplers) {
      const x = c.independent.map((n) => q.get(n) ?? 0);
      q.set(c.dependent, c.scale * c.fn(x[0] ?? 0));
    }
    return q;
  }

  /** Forward kinematics for one pose. */
  pose(pose: Record<string, number>): { bodies: Record<string, { p: number[]; R: number[][] }>; markers: Record<string, number[]>; muscles: Record<string, number> } {
    const q = this.coordValues(pose);
    const cache = new Map<string, Xf>();

    const spatial = (j: JointDef): Xf => {
      const val = (cn: string[]) => (cn.length ? q.get(cn[0]) ?? 0 : 0);
      const c = (i: number) => q.get(j.coords[i]) ?? 0;
      if (j.type === "PinJoint") return { R: rotAxis([0, 0, 1], c(0)), p: [0, 0, 0] };
      if (j.type === "UniversalJoint") return { R: mm(rotAxis([1, 0, 0], c(0)), rotAxis([0, 1, 0], c(1))), p: [0, 0, 0] };
      if (j.type === "WeldJoint") return ID();
      if (j.type === "CustomJoint") {
        let R = I3();
        const t: [number, number, number] = [0, 0, 0];
        j.axes.forEach((ax, i) => {
          const v = ax.fn(val(ax.coords));
          if (i < 3) R = mm(R, rotAxis(ax.axis, v));
          else for (let k = 0; k < 3; k++) t[k] += ax.axis[k] * v;
        });
        return { R, p: t };
      }
      throw new Error(`unsupported joint ${j.type}`);
    };

    // transform of a frame key (ground, body or joint-owned offset frame) in ground
    const frameXf = (key: string): Xf => {
      if (key === ground) return ID();
      const hit = cache.get(key);
      if (hit) return hit;
      let X: Xf;
      if (key.startsWith("/bodyset/")) X = bodyXf(key.slice("/bodyset/".length));
      else {
        const f = this.frames.get(key);
        if (!f) throw new Error(`unknown frame ${key}`);
        X = compose(frameXf(f.parent), f.X);
      }
      cache.set(key, X);
      return X;
    };

    const bodyXf = (name: string): Xf => {
      const key = "body:" + name;
      const hit = cache.get(key);
      if (hit) return hit;
      const j = this.jointByBody.get(name);
      let X: Xf = ID();
      if (j) {
        const Cg = compose(frameXf(j.parentKey), spatial(j)); // joint child frame in ground
        const childFrame = this.frames.get(j.childKey);
        X = childFrame ? compose(Cg, inverse(childFrame.X)) : Cg;
      }
      cache.set(key, X);
      return X;
    };

    const bodies: Record<string, { p: number[]; R: number[][] }> = {};
    for (const b of this.bodies) {
      const X = bodyXf(b);
      bodies[b] = { p: [...X.p], R: [[X.R[0], X.R[1], X.R[2]], [X.R[3], X.R[4], X.R[5]], [X.R[6], X.R[7], X.R[8]]] };
    }
    const markers: Record<string, number[]> = {};
    for (const mk of this.markers) markers[mk.name] = applyPt(frameXf(mk.frame), mk.loc);

    const muscles: Record<string, number> = {};
    for (const mu of this.muscles) {
      let len = 0;
      let prev: number[] | null = null;
      for (const pt of mu.points) {
        if (pt.kind === "cond") {
          const v = q.get(pt.coord!) ?? 0;
          if (v < pt.range![0] || v > pt.range![1]) continue;
        }
        const loc = pt.kind === "moving" ? [pt.fx!(q.get(pt.cx!) ?? 0), pt.fy!(q.get(pt.cy!) ?? 0), pt.fz!(q.get(pt.cz!) ?? 0)] : pt.loc;
        const x = applyPt(frameXf(pt.frame), loc);
        if (prev) len += Math.hypot(x[0] - prev[0], x[1] - prev[1], x[2] - prev[2]);
        prev = x;
      }
      muscles[mu.name] = len;
    }
    return { bodies, markers, muscles };
  }
}
