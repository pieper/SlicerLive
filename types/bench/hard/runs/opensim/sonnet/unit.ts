/** One generalized coordinate of a musculoskeletal model: a joint angle (radians) or translation (metres). */
interface ModelCoordinate {
  name: string;
  /** "rotational" or "translational". */
  motion: "rotational" | "translational";
  min: number;
  max: number;
  defaultValue: number;
  locked?: boolean;
  /** Set when a coupler constraint drives this coordinate from others. */
  drivenBy?: string[];
}

/** A drawable muscle: its path as body-fixed points, for a viewer to pose with the model. */
interface MuscleSpec {
  name: string;
  /** Path points: the body each is fixed to, and its position in that body (metres). */
  points: { body: string; position: Vec3 }[];
  /** Wrap objects the path passes over. */
  wrapObjects?: string[];
}

/** An OpenSim musculoskeletal model: bodies, joint coordinates, muscles and markers, posed by `coordinates`.
 *  The kinematics engine (`osim.ts`, native TypeScript) turns `coordinates` into body poses, marker
 *  positions and muscle lengths in the OpenSim ground frame (Y up, metres). */
class MusculoskeletalModel extends SceneNode {
  static type = "musculoskeletal-model";

  /** Where the model was read from: path or URL of the .osim file. */
  source?: string;
  /** The model's own units: metres and radians. */
  lengthUnits: "m" = "m";
  /** Current value of every coordinate, by name. */
  coordinates: Record<string, number> = {};
  /** The coordinate definitions: range, default, motion type. */
  coordinateInfo: ModelCoordinate[] = [];
  /** Body names, ground excluded. */
  bodies: string[] = [];
  /** Marker names. */
  markers: string[] = [];
  muscles: MuscleSpec[] = [];
  visible: boolean = true;
  /** Draw the muscles. */
  showMuscles: boolean = true;
  showMarkers: boolean = true;

  /** Set one coordinate. Radians for rotations, metres for translations. */
  setCoordinate(name: string, value: number): void {
    this.coordinates[name] = value;
  }

  /** Set several coordinates at once. */
  setCoordinates(values: Record<string, number>): void {
    for (const k of Object.keys(values)) this.coordinates[k] = values[k];
  }

  /** Put every coordinate back to its default. */
  resetPose(): void {
    const c: Record<string, number> = {};
    for (const info of this.coordinateInfo) c[info.name] = info.defaultValue;
    this.coordinates = c;
  }

  /** The value of one coordinate, or undefined if the model has none by that name. */
  coordinate(name: string): number | undefined {
    return this.coordinates[name];
  }
}

/** A recorded motion: coordinate tracks over time, for one model. */
class Motion extends SceneNode {
  static type = "motion";

  /** The model this motion drives. */
  model?: Ref<MusculoskeletalModel>;
  /** Sample times in seconds. */
  times: number[] = [];
  /** One track per coordinate: a value for every time (radians / metres). */
  tracks: Record<string, number[]> = {};
  /** Playback position in seconds. */
  time: number = 0;
  loop: boolean = false;

  get duration(): number {
    return this.times.length ? this.times[this.times.length - 1] - this.times[0] : 0;
  }

  /** Move the playhead. */
  seek(t: number): void {
    this.time = t;
  }

  /** Coordinate values at a time, interpolated linearly between samples. */
  valuesAt(t: number): Record<string, number> {
    const ts = this.times, out: Record<string, number> = {};
    if (ts.length === 0) return out;
    let i = 0;
    while (i + 1 < ts.length - 1 && ts[i + 1] <= t) i++;
    const j = Math.min(i + 1, ts.length - 1);
    const span = ts[j] - ts[i];
    const f = span > 0 ? Math.max(0, Math.min(1, (t - ts[i]) / span)) : 0;
    for (const k of Object.keys(this.tracks)) out[k] = this.tracks[k][i] * (1 - f) + this.tracks[k][j] * f;
    return out;
  }
}
