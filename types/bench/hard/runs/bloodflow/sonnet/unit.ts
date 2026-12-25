/// <reference path="../../../../../prelude.d.ts" />

interface TreeSegment {
  a: Int;
  b: Int;
  radius: Mm;
  length: Mm;
}

interface Stenosis {
  segment: Int;
  lengthFraction: number;
  diameterReduction: number;
}

interface ScenarioResult {
  name: string;
  meanInletPressure: number;
  systolicInletPressure: number;
  diastolicInletPressure: number;
  meanOutletFlow: number[];
}

/** A vessel tree: rigid straight tubes between nodes, extracted from a volume or segmentation. */
class VesselTree extends SceneNode {
  static type = "vesseltree";

  nodes: Vec3[] = [];
  segments: TreeSegment[] = [];
  inlet: Int = 0;
  outlets: Int[] = [];
  /** The volume the tree was extracted from. */
  volume?: Ref<SceneNode>;
  /** The segmentation the tree was extracted from. */
  segmentation?: Ref<SceneNode>;

  get segmentCount(): Int {
    return this.segments.length;
  }

  /** Poiseuille resistance of one segment, Pa s / mm^3, for a viscosity in Pa s. */
  segmentResistance(segment: Int, viscosity: number): number {
    const s = this.segments[segment];
    return (8 * viscosity * s.length) / (Math.PI * Math.pow(s.radius, 4));
  }
}

/** A physiological scenario run on a tree. */
class FlowScenario extends SceneNode {
  static type = "flowscenario";

  tree?: Ref<VesselTree>;
  inflowScale: number = 1;
  heartRateScale: number = 1;
  distalResistanceScale: number = 1;
  stenoses: Stenosis[] = [];
  results?: ScenarioResult;

  addStenosis(segment: Int, lengthFraction: number, diameterReduction: number): void {
    if (lengthFraction < 0 || lengthFraction > 1) throw new RangeError("lengthFraction must be in [0, 1]");
    if (diameterReduction < 0 || diameterReduction >= 1) throw new RangeError("diameterReduction must be in [0, 1)");
    this.stenoses.push({ segment, lengthFraction, diameterReduction });
  }
}
