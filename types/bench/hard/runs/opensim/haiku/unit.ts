/// <reference path="../../../../../prelude.d.ts" />
// OpenSim musculoskeletal model and motion as SlicerLive scene nodes.
// The kinematics live in run.ts/opensim.ts; these nodes hold the posed state and the motion.

/** An OpenSim model. Its coordinates are the pose; bodies, markers and muscles are computed by the
 *  native kinematics engine from the model file and these values. */
class MusculoskeletalModel extends SceneNode {
  static type = "musculoskeletal";

  /** Absolute path of the .osim file this model was read from. */
  modelPath: string = "";
  /** Independent coordinate values by name, in model units (radians or metres). */
  coordinates: Record<string, number> = {};

  /** Pose one coordinate. Recorded as an op so every peer applies it. */
  setCoordinate(name: string, value: number): void {
    this.coordinates[name] = value;
  }
}

/** Coordinate tracks over time, drawn from one model. */
class Motion extends SceneNode {
  static type = "motion";

  model?: Ref<MusculoskeletalModel>;
  /** Frame times in seconds. */
  times: number[] = [];
  /** Coordinate name to one value per time, in model units. */
  tracks: Record<string, number[]> = {};

  /** Pose the model at one frame of this motion. */
  setFrame(index: number): void {
    const m = this.model;
    if (!m) throw new RangeError(`${this.id} has no model`);
    for (const name of Object.keys(this.tracks)) {
      const track = this.tracks[name];
      if (index < 0 || index >= track.length) throw new RangeError(`${this.id} has no frame ${index}`);
      m.setCoordinate(name, track[index]);
    }
  }
}
