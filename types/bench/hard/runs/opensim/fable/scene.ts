// Bridge between the kinematics engine (opensim.ts) and the scene node classes (unit.ts):
// fill a MusculoskeletalModel node from a parsed .osim, and draw data for a node's current pose.
import { type Model, musclePath, parseOsim, poseModel, markerPositions, type V3 } from "./opensim.ts";

/** Fields for `scene.create("MusculoskeletalModel", ...)` from a parsed model. */
export function modelNodeFields(model: Model, source?: string): Record<string, unknown> {
  const coordinates: Record<string, number> = {};
  for (const c of model.coordinates) coordinates[c.name] = c.defaultValue;
  const fin = (v: number) => Number.isFinite(v) ? v : undefined;
  const couplers = [];
  for (const k of model.couplers) {
    if (k.independents.length !== 1) continue;
    const f0 = k.fn([0]), f1 = k.fn([1]), f2 = k.fn([2]);
    if (Math.abs(f2 - f1 - (f1 - f0)) > 1e-9) continue; // not linear: the engine still enforces it when posing
    couplers.push({ dependent: k.dependent, independent: k.independents[0], slope: f1 - f0, offset: f0, scale: k.scale });
    coordinates[k.dependent] = k.scale * ((f1 - f0) * coordinates[k.independents[0]] + f0);
  }
  const parentOf = new Map(model.joints.map((j) => [j.child.base, j.parent.base]));
  const fields: Record<string, unknown> = {
    name: model.name,
    coordinates,
    coordinateSet: model.coordinates.map((c) => ({
      name: c.name, joint: c.joint, motionType: c.motionType, defaultValue: c.defaultValue,
      ...(fin(c.range[0]) !== undefined ? { min: c.range[0] } : {}), ...(fin(c.range[1]) !== undefined ? { max: c.range[1] } : {}),
      ...(c.locked ? { locked: true } : {}), ...(c.clamped ? { clamped: true } : {}), ...(c.dependent ? { dependent: true } : {}),
    })),
    couplers,
    bodies: model.bodies.map((b) => ({
      name: b.name, ...(parentOf.has(b.name) ? { parent: parentOf.get(b.name) } : {}),
      ...(b.meshes.length ? { meshes: b.meshes.map((m) => m.file), meshScale: b.meshes[0].scale } : {}),
    })),
    markers: model.markers.map((m) => ({ name: m.name, body: m.frame.base, location: m.location })),
    muscles: model.muscles.map((m) => ({ name: m.name, ...(m.color ? { color: m.color } : {}), ...(m.wraps.length ? { wraps: m.wraps.map((w) => w.object.name) } : {}) })),
  };
  if (source) fields.source = source;
  return fields;
}

/** What a viewer draws for a pose: body transforms (4x4, row by row, metres), markers and muscle polylines in ground. */
export function drawData(model: Model, coordinates: Record<string, number>) {
  const posed = poseModel(model, coordinates);
  const bodies: Record<string, number[]> = {};
  for (const b of model.bodies) {
    const X = posed.bodies.get(b.name)!;
    bodies[b.name] = [X.R[0], X.R[1], X.R[2], X.p[0], X.R[3], X.R[4], X.R[5], X.p[1], X.R[6], X.R[7], X.R[8], X.p[2], 0, 0, 0, 1];
  }
  const muscles: Record<string, { length: number; points: V3[] }> = {};
  for (const m of model.muscles) muscles[m.name] = musclePath(model, posed, m);
  return { coordinates: posed.q, bodies, markers: markerPositions(model, posed), muscles };
}

export { parseOsim };
