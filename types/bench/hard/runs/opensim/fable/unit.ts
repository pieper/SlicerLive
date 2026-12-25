/// <reference path="../../../../../prelude.d.ts" />

/** One generalized coordinate of a musculoskeletal model: a joint angle (radians) or a translation (metres). */
interface ModelCoordinate {
  name: string;
  /** The joint that owns it. */
  joint?: string;
  motionType: "rotational" | "translational" | "coupled";
  /** Value before anything is set, in radians or metres. */
  defaultValue: number;
  /** Allowed range, in radians or metres. */
  min?: number;
  max?: number;
  /** A locked coordinate keeps its value: setCoordinate refuses it. */
  locked?: boolean;
  /** Keep values inside [min, max] when set. */
  clamped?: boolean;
  /** Driven by a coupler constraint: it follows another coordinate and cannot be set. */
  dependent?: boolean;
}

/** A coupler constraint with a linear law: dependent = scale * (slope * independent + offset). */
interface CoordinateCoupler {
  dependent: string;
  independent: string;
  slope: number;
  offset: number;
  scale: number;
}

/** A rigid body: its name, the body it hangs from, and the surface files drawn with it. */
interface ModelBody {
  name: string;
  parent?: string;
  /** Mesh files (.vtp, .stl, .obj) fixed in the body frame, relative to `geometryBase`. */
  meshes?: string[];
  /** Scale applied to each mesh, x y z. */
  meshScale?: number[];
}

/** A marker fixed to a body, in the body frame, in metres. */
interface ModelMarker {
  name: string;
  body: string;
  location: [number, number, number];
}

/** A muscle-tendon unit as the viewer needs it: its name, colour and whether it wraps over surfaces. */
interface ModelMuscle {
  name: string;
  color?: [number, number, number];
  /** Names of the wrap surfaces its path may run over. */
  wraps?: string[];
  visible?: boolean;
}

/** An OpenSim musculoskeletal model in the scene: bodies joined by coordinates, markers and muscles.
 *
 *  The node holds the pose (`coordinates`) and what a viewer needs to list and draw the model. Body
 *  transforms, marker positions and muscle paths are derived from `source` and `coordinates` by the
 *  kinematics engine (opensim.ts: parseOsim, poseModel, musclePath), so they are not stored here.
 *  OpenSim's own frame is kept: metres, Y up. `modelToRAS` places it in patient space. */
class MusculoskeletalModel extends SceneNode {
  static type = "musculoskeletalModel";

  /** Where the .osim file is: a URL or a path. */
  source?: string;
  /** Where mesh files named by the bodies are found. */
  geometryBase?: string;
  /** Coordinate name to value, in the model's units (radians, metres). */
  coordinates: Record<string, number> = {};
  /** The coordinates the model defines, in model order. */
  coordinateSet: ModelCoordinate[] = [];
  /** Linear coupler constraints, applied whenever an independent coordinate changes. */
  couplers: CoordinateCoupler[] = [];
  bodies: ModelBody[] = [];
  markers: ModelMarker[] = [];
  muscles: ModelMuscle[] = [];
  /** OpenSim ground frame (metres, Y up) to patient space (RAS, millimetres). Row by row. */
  modelToRAS: Matrix4 = [0, 0, 1000, 0, 1000, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 0, 1];
  visible: boolean = true;
  showBones: boolean = true;
  showMuscles: boolean = true;
  showMarkers: boolean = true;
  showWrapSurfaces: boolean = false;
  boneColor: Rgba = [0.93, 0.9, 0.82, 1];
  muscleColor: Rgba = [0.75, 0.15, 0.12, 1];
  /** Drawn radius of a muscle line, in millimetres. */
  muscleRadius: Mm = 3;
  markerRadius: Mm = 6;
  /** The muscle picked in the views, if any. */
  selectedMuscle?: string;

  /** Set one coordinate, in radians or metres. Coupled coordinates follow. */
  setCoordinate(name: string, value: number): void {
    const spec = this.coordinateSet.find((c) => c.name === name);
    if (this.coordinateSet.length > 0 && !spec) throw new RangeError(`${this.id} has no coordinate "${name}"`);
    if (!Number.isFinite(value)) throw new RangeError(`coordinate "${name}" needs a finite value`);
    if (spec?.dependent) throw new RangeError(`coordinate "${name}" is driven by a coupler constraint and cannot be set`);
    if (spec?.locked) throw new RangeError(`coordinate "${name}" is locked`);
    let v = value;
    if (spec?.clamped) {
      if (spec.min !== undefined && v < spec.min) v = spec.min;
      if (spec.max !== undefined && v > spec.max) v = spec.max;
    }
    this.coordinates[name] = v;
    for (const k of this.couplers) if (k.independent === name) this.coordinates[k.dependent] = k.scale * (k.slope * v + k.offset);
  }

  /** Set several coordinates at once: one op for a whole pose (a frame of a motion, an IK result).
   *  Names the model does not have, locked and dependent coordinates are skipped. */
  setCoordinates(values: Record<string, number>): void {
    for (const name of Object.keys(values)) {
      const spec = this.coordinateSet.find((c) => c.name === name);
      const v = values[name];
      if (this.coordinateSet.length > 0 && !spec) continue;
      if (spec?.dependent || spec?.locked || !Number.isFinite(v)) continue;
      this.coordinates[name] = v;
    }
    for (const k of this.couplers) {
      const q = this.coordinates[k.independent];
      if (q !== undefined) this.coordinates[k.dependent] = k.scale * (k.slope * q + k.offset);
    }
  }

  /** Put every coordinate back to its default value. */
  resetPose(): void {
    const q: Record<string, number> = {};
    for (const c of this.coordinateSet) q[c.name] = c.defaultValue;
    for (const k of this.couplers) if (q[k.independent] !== undefined) q[k.dependent] = k.scale * (k.slope * q[k.independent] + k.offset);
    this.coordinates = q;
  }

  /** Lock or unlock a coordinate at its current value. */
  setLocked(name: string, locked: boolean): void {
    const spec = this.coordinateSet.find((c) => c.name === name);
    if (!spec) throw new RangeError(`${this.id} has no coordinate "${name}"`);
    spec.locked = locked;
  }

  setMuscleVisible(name: string, visible: boolean): void {
    const m = this.muscles.find((x) => x.name === name);
    if (!m) throw new RangeError(`${this.id} has no muscle "${name}"`);
    m.visible = visible;
  }

  /** The value of a coordinate: what was set, or its default. */
  coordinate(name: string): number {
    const v = this.coordinates[name];
    if (v !== undefined) return v;
    return this.coordinateSet.find((c) => c.name === name)?.defaultValue ?? 0;
  }

  /** The coordinates a user can drive: not locked, not driven by a coupler. */
  get freeCoordinates(): string[] {
    return this.coordinateSet.filter((c) => !c.locked && !c.dependent).map((c) => c.name);
  }

  /** Degrees of freedom left to the user. */
  get degreesOfFreedom(): Int {
    return this.freeCoordinates.length;
  }
}

/** Coordinate values over time for one model: an inverse-kinematics result or a recorded motion. */
class Motion extends SceneNode {
  static type = "motion";

  /** The model this motion poses. */
  model?: Ref<MusculoskeletalModel>;
  /** Sample times in seconds, increasing. */
  times: number[] = [];
  /** Coordinate name to one value per sample time, in the model's units (radians, metres). */
  tracks: Record<string, number[]> = {};
  /** The current time in seconds. */
  time: number = 0;
  playing: boolean = false;
  /** Playback speed: 1 is real time. */
  rate: number = 1;
  loop: boolean = true;
  /** Where the motion came from: a .mot/.sto file, or the marker file an IK run used. */
  source?: string;

  /** Replace the samples. Every track needs one value per time. */
  setSamples(times: number[], tracks: Record<string, number[]>): void {
    for (const name of Object.keys(tracks)) if (tracks[name].length !== times.length) throw new RangeError(`track "${name}" has ${tracks[name].length} values for ${times.length} times`);
    this.times = times;
    this.tracks = tracks;
    this.time = times.length > 0 ? times[0] : 0;
  }

  /** Move the current time, kept inside the motion. */
  seek(time: number): void {
    if (!Number.isFinite(time)) throw new RangeError("seek needs a finite time");
    const n = this.times.length;
    this.time = n === 0 ? 0 : Math.min(this.times[n - 1], Math.max(this.times[0], time));
  }

  play(rate?: number): void {
    if (rate !== undefined) this.rate = rate;
    this.playing = true;
  }

  pause(): void {
    this.playing = false;
  }

  /** Length of the motion in seconds. */
  get duration(): number {
    const n = this.times.length;
    return n > 1 ? this.times[n - 1] - this.times[0] : 0;
  }

  get frameCount(): Int {
    return this.times.length;
  }

  /** Coordinate values at a time (the current time if none is given), linearly interpolated. */
  sample(time?: number): Record<string, number> {
    const out: Record<string, number> = {};
    const n = this.times.length;
    if (n === 0) return out;
    const t = time === undefined ? this.time : time;
    let i = 0;
    while (i < n - 2 && this.times[i + 1] <= t) i++;
    const t0 = this.times[i], t1 = n > 1 ? this.times[i + 1] : t0;
    const f = t1 > t0 ? Math.min(1, Math.max(0, (t - t0) / (t1 - t0))) : 0;
    for (const name of Object.keys(this.tracks)) {
      const v = this.tracks[name];
      const a = v[i], b = n > 1 ? v[i + 1] : a;
      if (a === undefined || b === undefined) continue;
      out[name] = a + (b - a) * f;
    }
    return out;
  }

  /** Pose the model at a time (the current time if none is given). Returns how many coordinates were sent.
   *  This is a query that calls the model's own command, so the pose change is recorded as the model's op. */
  apply(time?: number): Int {
    const m = this.model;
    if (!m) return 0;
    const q = this.sample(time);
    m.setCoordinates(q);
    return Object.keys(q).length;
  }
}
