// Native OpenSim (.osim) reader and kinematics / muscle-path engine. No OpenSim at run time.
import { child, kids, nums, parseXml, txt, type XNode } from "./xml.ts";
import { Spline } from "./spline.ts";

export type V3 = [number, number, number];
export type M3 = [number, number, number, number, number, number, number, number, number]; // row-major
export interface Xf { R: M3; p: V3 }

const I3: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
export const mmul = (a: M3, b: M3): M3 => {
  const r = new Array(9) as M3;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return r;
};
export const mvec = (a: M3, v: V3): V3 => [a[0] * v[0] + a[1] * v[1] + a[2] * v[2], a[3] * v[0] + a[4] * v[1] + a[5] * v[2], a[6] * v[0] + a[7] * v[1] + a[8] * v[2]];
export const mT = (a: M3): M3 => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
const vadd = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vsub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vnorm = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const xmul = (a: Xf, b: Xf): Xf => ({ R: mmul(a.R, b.R), p: vadd(mvec(a.R, b.p), a.p) });
export const xinv = (a: Xf): Xf => { const Rt = mT(a.R); const t = mvec(Rt, a.p); return { R: Rt, p: [-t[0], -t[1], -t[2]] }; };
export const xpt = (a: Xf, v: V3): V3 => vadd(mvec(a.R, v), a.p);
const MAXIT = Number(Deno.env.get("MAXIT") ?? 30);
const IDX: Xf = { R: I3, p: [0, 0, 0] };

export function rotAxis(ax: V3, th: number): M3 {
  const n = Math.hypot(ax[0], ax[1], ax[2]);
  const x = ax[0] / n, y = ax[1] / n, z = ax[2] / n, c = Math.cos(th), s = Math.sin(th), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}
const rx = (a: number) => rotAxis([1, 0, 0], a), ry = (a: number) => rotAxis([0, 1, 0], a), rz = (a: number) => rotAxis([0, 0, 1], a);
/** OpenSim body-fixed X-Y-Z Euler angles. */
const eulerXYZ = (e: number[]): M3 => mmul(mmul(rx(e[0]), ry(e[1])), rz(e[2]));

// ---------------------------------------------------------------- functions
export type Fn = (q: number[]) => number;
export function parseFn(n: XNode): Fn {
  switch (n.tag) {
    case "Constant": { const v = Number(txt(n, "value", "0")); return () => v; }
    case "LinearFunction": { const c = nums(txt(n, "coefficients")); return (q) => c[0] * q[0] + c[1]; }
    case "PolynomialFunction": { const c = nums(txt(n, "coefficients")); return (q) => c.reduce((a, k) => a * q[0] + k, 0); }
    case "SimmSpline": { const s = new Spline(nums(txt(n, "x")), nums(txt(n, "y"))); return (q) => s.value(q[0]); }
    case "MultiplierFunction": {
      const f = parseFn(kids(child(n, "function"))[0]); const sc = Number(txt(n, "scale", "1"));
      return (q) => sc * f(q);
    }
    default: throw new Error("unsupported function " + n.tag);
  }
}
const fnOf = (holder: XNode): Fn => {
  const f = holder.children.find((c) => /Function$|^Constant$|^SimmSpline$/.test(c.tag));
  if (!f) throw new Error("no function in " + holder.tag);
  return parseFn(f);
};

// ---------------------------------------------------------------- model
export interface Coord { name: string; def: number; min: number; max: number; locked: boolean }
interface Axis { axis: V3; coords: string[]; fn: Fn }
interface Joint {
  name: string; type: string; parent: string; child: string; Xp: Xf; Xc: Xf; coords: string[]; axes: Axis[];
}
interface Coupler { dep: string; indep: string[]; fn: Fn; scale: number }
interface PPoint {
  body: string; loc: V3;
  cond?: { coord: string; lo: number; hi: number };
  moving?: { cx: string; cy: string; cz: string; fx: Fn; fy: Fn; fz: Fn };
}
interface WrapObj { name: string; body: string; Xb: Xf; radius: number; length: number; quadrant: string; active: boolean }
interface PathWrapRef { obj: string; method: string; r0: number; r1: number }
export interface Muscle { name: string; pts: PPoint[]; wraps: PathWrapRef[] }
export interface Marker { name: string; body: string; loc: V3 }

export class OsimModel {
  coords = new Map<string, Coord>();
  coordOrder: string[] = [];
  joints: Joint[] = [];
  couplers: Coupler[] = [];
  bodies: string[] = [];
  muscles: Muscle[] = [];
  markers: Marker[] = [];
  wrapObjs = new Map<string, WrapObj>();
  name = "";
  lastPath: V3[] = [];
  private jointOfBody = new Map<string, Joint>();

  static parse(xml: string): OsimModel {
    const doc = parseXml(xml);
    const m = new OsimModel();
    m.build(child(doc, "Model")!);
    return m;
  }

  private build(model: XNode) {
    this.name = model.attrs.name ?? "";
    const frames = new Map<string, { body: string; X: Xf }>(); // absolute "/path" -> frame
    frames.set("/ground", { body: "ground", X: IDX });
    this.bodies.push("ground");
    const bodyset = child(model, "BodySet");
    const bodyNodes = kids(child(bodyset, "objects"), "Body");
    for (const b of bodyNodes) {
      const nm = b.attrs.name;
      this.bodies.push(nm);
      frames.set("/bodyset/" + nm, { body: nm, X: IDX });
    }
    const addWraps = (holder: XNode, bodyName: string) => {
      for (const w of kids(child(child(holder, "WrapObjectSet"), "objects"))) {
        if (w.tag !== "WrapCylinder") continue; // other shapes are not present in the shipped models
        const rot = eulerXYZ(nums(txt(w, "xyz_body_rotation", "0 0 0")));
        const tr = nums(txt(w, "translation", "0 0 0")) as V3;
        this.wrapObjs.set(w.attrs.name, {
          name: w.attrs.name, body: bodyName, Xb: { R: rot, p: tr },
          radius: Number(txt(w, "radius")), length: Number(txt(w, "length")),
          quadrant: txt(w, "quadrant", "all"), active: txt(w, "active", "true") !== "false",
        });
      }
    };
    for (const b of bodyNodes) addWraps(b, b.attrs.name);
    const ground = child(model, "Ground"); if (ground) addWraps(ground, "ground");

    // offset frames on bodies (if any)
    for (const b of bodyNodes) for (const f of kids(child(b, "frames"), "PhysicalOffsetFrame")) this.addOffset(frames, f, "/bodyset/" + b.attrs.name + "/" + f.attrs.name, (s) => s);

    // joints
    for (const j of kids(child(child(model, "JointSet"), "objects"))) {
      const jn = j.attrs.name;
      const local = new Map<string, string>();
      for (const f of kids(child(j, "frames"), "PhysicalOffsetFrame")) {
        const abs = "/jointset/" + jn + "/" + f.attrs.name;
        local.set(f.attrs.name, abs);
      }
      const resolve = (s: string) => s.startsWith("/") ? s : (local.get(s) ?? ("/jointset/" + jn + "/" + s));
      // offsets may chain, so register all, retrying until resolved
      const pending = kids(child(j, "frames"), "PhysicalOffsetFrame");
      for (let guard = 0; pending.length && guard < 10; guard++) {
        for (let k = pending.length - 1; k >= 0; k--) {
          const f = pending[k];
          const par = resolve(txt(f, "socket_parent"));
          if (frames.has(par)) { this.addOffset(frames, f, "/jointset/" + jn + "/" + f.attrs.name, resolve); pending.splice(k, 1); }
        }
      }
      const pf = frames.get(resolve(txt(j, "socket_parent_frame")))!;
      const cf = frames.get(resolve(txt(j, "socket_child_frame")))!;
      const coordNodes = kids(child(j, "coordinates"), "Coordinate");
      const names: string[] = [];
      for (const c of coordNodes) {
        const r = nums(txt(c, "range", "-1e9 1e9"));
        this.coords.set(c.attrs.name, { name: c.attrs.name, def: Number(txt(c, "default_value", "0")), min: r[0], max: r[1], locked: txt(c, "locked") === "true" });
        this.coordOrder.push(c.attrs.name); names.push(c.attrs.name);
      }
      const axes: Axis[] = [];
      const st = child(j, "SpatialTransform");
      if (st) for (const ta of kids(st, "TransformAxis")) {
        const cs = txt(ta, "coordinates").split(/\s+/).filter((s) => s);
        axes.push({ axis: nums(txt(ta, "axis")) as V3, coords: cs, fn: fnOf(ta) });
      }
      const joint: Joint = { name: jn, type: j.tag, parent: pf.body, child: cf.body, Xp: pf.X, Xc: cf.X, coords: names, axes };
      this.joints.push(joint);
      this.jointOfBody.set(cf.body, joint);
    }
    // constraints
    for (const c of kids(child(child(model, "ConstraintSet"), "objects"), "CoordinateCouplerConstraint")) {
      if (txt(c, "isEnforced", "true") === "false") continue;
      this.couplers.push({
        dep: txt(c, "dependent_coordinate_name"), indep: txt(c, "independent_coordinate_names").split(/\s+/).filter((s) => s),
        fn: fnOf(child(c, "coupled_coordinates_function")!), scale: Number(txt(c, "scale_factor", "1")),
      });
    }
    // muscles
    for (const f of kids(child(child(model, "ForceSet"), "objects"))) {
      if (!/Muscle/.test(f.tag)) continue;
      const gp = child(f, "GeometryPath")!;
      const pts: PPoint[] = [];
      for (const p of kids(child(child(gp, "PathPointSet"), "objects"))) {
        const body = frames.get(txt(p, "socket_parent_frame"))!.body;
        const base: PPoint = { body, loc: nums(txt(p, "location", "0 0 0")) as V3 };
        const cn = (s: string) => txt(p, s).split("/").pop()!;
        if (p.tag === "ConditionalPathPoint") { const r = nums(txt(p, "range")); base.cond = { coord: cn("socket_coordinate"), lo: r[0], hi: r[1] }; }
        else if (p.tag === "MovingPathPoint") {
          base.moving = {
            cx: cn("socket_x_coordinate"), cy: cn("socket_y_coordinate"), cz: cn("socket_z_coordinate"),
            fx: fnOf(child(p, "x_location")!), fy: fnOf(child(p, "y_location")!), fz: fnOf(child(p, "z_location")!),
          };
        }
        pts.push(base);
      }
      const wraps: PathWrapRef[] = kids(child(child(gp, "PathWrapSet"), "objects"), "PathWrap").map((w) => {
        const r = nums(txt(w, "range", "-1 -1"));
        return { obj: txt(w, "wrap_object"), method: txt(w, "method", "hybrid"), r0: r[0], r1: r[1] };
      });
      this.muscles.push({ name: f.attrs.name, pts, wraps });
    }
    // markers
    for (const mk of kids(child(child(model, "MarkerSet"), "objects"), "Marker")) {
      const fr = frames.get(txt(mk, "socket_parent_frame"));
      if (!fr) continue;
      const loc = nums(txt(mk, "location")) as V3;
      this.markers.push({ name: mk.attrs.name, body: fr.body, loc: xpt(fr.X, loc) });
    }
  }

  private addOffset(frames: Map<string, { body: string; X: Xf }>, f: XNode, abs: string, resolve: (s: string) => string) {
    const par = frames.get(resolve(txt(f, "socket_parent")))!;
    const X: Xf = { R: eulerXYZ(nums(txt(f, "orientation", "0 0 0"))), p: nums(txt(f, "translation", "0 0 0")) as V3 };
    frames.set(abs, { body: par.body, X: xmul(par.X, X) });
  }

  // ------------------------------------------------------------- state
  /** Full coordinate vector: defaults, then given independents, then coupled dependents. Locked coordinates keep the default. */
  coordinateValues(pose: Record<string, number>): Map<string, number> {
    const q = new Map<string, number>();
    for (const [k, c] of this.coords) q.set(k, c.def);
    for (const [k, v] of Object.entries(pose)) { const c = this.coords.get(k); if (c && !c.locked && typeof v === "number") q.set(k, v); }
    for (const cp of this.couplers) q.set(cp.dep, cp.scale * cp.fn(cp.indep.map((n) => q.get(n)!)));
    return q;
  }

  private jointMotion(j: Joint, q: Map<string, number>): Xf {
    const cv = (n: string) => q.get(n)!;
    switch (j.type) {
      case "WeldJoint": return IDX;
      case "PinJoint": return { R: rz(cv(j.coords[0])), p: [0, 0, 0] };
      case "SliderJoint": return { R: I3, p: [cv(j.coords[0]), 0, 0] };
      case "UniversalJoint": return { R: mmul(rx(cv(j.coords[0])), ry(cv(j.coords[1]))), p: [0, 0, 0] };
      case "CustomJoint": {
        const val = (a: Axis) => a.fn(a.coords.map(cv));
        let R = I3; let p: V3 = [0, 0, 0];
        for (let i = 0; i < 3; i++) R = mmul(R, rotAxis(j.axes[i].axis, val(j.axes[i])));
        for (let i = 3; i < 6; i++) { const a = j.axes[i], v = val(a), n = Math.hypot(...a.axis); p = vadd(p, [a.axis[0] / n * v, a.axis[1] / n * v, a.axis[2] / n * v]); }
        return { R, p };
      }
      default: throw new Error("unsupported joint " + j.type);
    }
  }

  bodyTransforms(q: Map<string, number>): Map<string, Xf> {
    const out = new Map<string, Xf>();
    out.set("ground", IDX);
    const get = (b: string): Xf => {
      const have = out.get(b); if (have) return have;
      const j = this.jointOfBody.get(b)!;
      const Xg = xmul(xmul(xmul(get(j.parent), j.Xp), this.jointMotion(j, q)), xinv(j.Xc));
      out.set(b, Xg); return Xg;
    };
    for (const b of this.bodies) get(b);
    return out;
  }

  muscleLength(mu: Muscle, q: Map<string, number>, X: Map<string, Xf>): number {
    type N = { p: V3; arc?: number; idx?: number; owner?: number };
    let path: N[] = [];
    for (const pt of mu.pts) {
      if (pt.cond) { const v = q.get(pt.cond.coord)!; if (v < pt.cond.lo || v > pt.cond.hi) continue; }
      let loc = pt.loc;
      if (pt.moving) { const mv = pt.moving; loc = [mv.fx([q.get(mv.cx)!]), mv.fy([q.get(mv.cy)!]), mv.fz([q.get(mv.cz)!])]; }
      path.push({ p: xpt(X.get(pt.body)!, loc), idx: path.length + 1 });
    }
    const total = () => { let l = 0; for (let i = 0; i + 1 < path.length; i++) l += path[i].arc !== undefined ? path[i].arc! : vnorm(vsub(path[i + 1].p, path[i].p)); return l; };
    const active = mu.wraps.map((w) => ({ w, wo: this.wrapObjs.get(w.obj)! })).filter((x) => x.wo && x.wo.active);
    let last = Infinity;
    for (let iter = 0; active.length && iter < MAXIT; iter++) {
      active.forEach(({ w, wo }, wi) => {
        const Xw = xmul(X.get(wo.body)!, wo.Xb);
        const inv = xinv(Xw);
        path = path.filter((n) => n.owner !== wi);
        let best: { i: number; r: NonNullable<ReturnType<typeof wrapCylinder>> } | null = null;
        for (let i = 0; i + 1 < path.length; i++) {
          if (path[i].arc !== undefined) continue;
          if (w.r0 > 0) {
            let a: number | undefined, b2: number | undefined;
            for (let k = i; k >= 0 && a === undefined; k--) a = path[k].idx;
            for (let k = i + 1; k < path.length && b2 === undefined; k++) b2 = path[k].idx;
            if (a === undefined || b2 === undefined || a < w.r0 || b2 > w.r1) continue;
          }
          const r = wrapCylinder(xpt(inv, path[i].p), xpt(inv, path[i + 1].p), wo);
          if (r && (!best || r.arcLen < best.r.arcLen)) best = { i, r };
        }
        const next = path.slice();
        if (best) next.splice(best.i + 1, 0, { p: xpt(Xw, best.r.t1), arc: best.r.arcLen, owner: wi }, { p: xpt(Xw, best.r.t2), owner: wi });
        path = next;
      });
      const l = total();
      if (Math.abs(l - last) < 1e-9) break;
      last = l;
    }
    this.lastPath = path.map((n) => n.p);
    let len = 0;
    for (let i = 0; i + 1 < path.length; i++) len += path[i].arc !== undefined ? path[i].arc! : vnorm(vsub(path[i + 1].p, path[i].p));
    return len;
  }

  pose(pose: Record<string, number>) {
    const q = this.coordinateValues(pose);
    const X = this.bodyTransforms(q);
    const bodies: Record<string, { p: V3; R: number[][] }> = {};
    for (const b of this.bodies) {
      if (b === "ground") continue;
      const t = X.get(b)!;
      bodies[b] = { p: t.p, R: [[t.R[0], t.R[1], t.R[2]], [t.R[3], t.R[4], t.R[5]], [t.R[6], t.R[7], t.R[8]]] };
    }
    const markers: Record<string, V3> = {};
    for (const mk of this.markers) markers[mk.name] = xpt(X.get(mk.body)!, mk.loc);
    const muscles: Record<string, number> = {};
    for (const mu of this.muscles) muscles[mu.name] = this.muscleLength(mu, q, X);
    return { bodies, markers, muscles };
  }
}

// ---------------------------------------------------------------- cylinder wrapping
/** Shortest path from p1 to p2 (cylinder frame, axis z) over the cylinder, or null when the straight line is clear. */
export function wrapCylinder(p1: V3, p2: V3, wo: WrapObj): { t1: V3; t2: V3; arcLen: number } | null {
  const r = wo.radius, h = wo.length / 2;
  const d1 = Math.hypot(p1[0], p1[1]), d2 = Math.hypot(p2[0], p2[1]);
  if (d1 <= r || d2 <= r) return null;
  // does the planar segment cross the disc?
  const dx = p2[0] - p1[0], dy = p2[1] - p1[1], dd = dx * dx + dy * dy;
  if (dd < 1e-18) return null;
  const tt = Math.max(0, Math.min(1, -(p1[0] * dx + p1[1] * dy) / dd));
  if (Math.hypot(p1[0] + tt * dx, p1[1] + tt * dy) >= r) return null;
  const th1 = Math.atan2(p1[1], p1[0]), th2 = Math.atan2(p2[1], p2[0]);
  const a1 = Math.acos(r / d1), a2 = Math.acos(r / d2);
  const s1 = Math.sqrt(d1 * d1 - r * r), s2 = Math.sqrt(d2 * d2 - r * r);
  const TWO = 2 * Math.PI;
  const mod = (a: number) => ((a % TWO) + TWO) % TWO;
  const cands: { f1: number; f2: number; arc: number; mid: number }[] = [];
  { const f1 = th1 + a1, f2 = th2 - a2, arc = mod(f2 - f1); cands.push({ f1, f2: f1 + arc, arc, mid: f1 + arc / 2 }); }
  { const f1 = th1 - a1, f2 = th2 + a2, arc = mod(f1 - f2); cands.push({ f1, f2: f1 - arc, arc, mid: f1 - arc / 2 }); }
  const quad = (a: number) => {
    const x = Math.cos(a), y = Math.sin(a);
    switch (wo.quadrant) { case "x": return x > 0; case "-x": return x < 0; case "y": return y > 0; case "-y": return y < 0; default: return true; }
  };
  let best: typeof cands[number] | null = null;
  for (const c of cands) { if (!quad(c.mid)) continue; if (!best || c.arc < best.arc) best = c; }
  if (!best) return null;
  const arcPlanar = best.arc * r, L = s1 + arcPlanar + s2, dz = p2[2] - p1[2];
  const z1 = p1[2] + dz * s1 / L, z2 = p1[2] + dz * (s1 + arcPlanar) / L;
  if (Math.abs(z1) > h || Math.abs(z2) > h) return null;
  return { t1: [r * Math.cos(best.f1), r * Math.sin(best.f1), z1], t2: [r * Math.cos(best.f2), r * Math.sin(best.f2), z2], arcLen: Math.hypot(arcPlanar, z2 - z1) };
}
