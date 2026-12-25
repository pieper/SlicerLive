/// <reference path="../prelude.d.ts" />

interface ControlPoint {
  position: Vec3;
  id?: string;
  label?: string;
  visible?: boolean;
  selected?: boolean;
  locked?: boolean;
}

/** Points placed in patient space: a fiducial list, a line, an angle, a curve, a plane or a box. */
class Markup extends SceneNode {
  static type = "markup";

  markupType: "fiducial" | "line" | "angle" | "curve" | "closedCurve" | "plane" | "roi" = "fiducial";
  controlPoints: ControlPoint[] = [];
  locked: boolean = false;
  color?: Rgba;
  visible: boolean = true;
  glyphScale?: number;
  textScale?: number;
  /** The drawn curve, where it differs from the control points. */
  linePoints?: Vec3[];
  closed?: boolean;
  /** Plane markups: the four corners. */
  corners?: Vec3[];
  /** Box markups. */
  center?: Vec3;
  size?: Vec3;

  /** Append a control point. */
  addControlPoint(position: Vec3, label?: string): void {
    this.controlPoints.push(label === undefined ? { position } : { position, label });
  }

  /** Move one control point. */
  setControlPoint(index: Int, position: Vec3): void {
    const p = this.controlPoints[index];
    if (!p) throw new RangeError(`${this.id} has no control point ${index}`);
    p.position = position;
  }

  removeControlPoint(index: Int): void {
    this.controlPoints.splice(index, 1);
  }

  /** Summed distance along the control points, in millimetres. */
  get length(): Mm {
    let sum = 0;
    const p = this.controlPoints;
    for (let i = 1; i < p.length; i++) sum += Math.hypot(p[i].position[0] - p[i - 1].position[0], p[i].position[1] - p[i - 1].position[1], p[i].position[2] - p[i - 1].position[2]);
    return sum;
  }
}
