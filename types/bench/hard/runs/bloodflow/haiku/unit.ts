// Scene vocabulary for vessel models and flow scenarios.
// A VesselTree is the reduced-order tree (centrelines and radii, mm); a FlowScenario is one
// physiological case run on a tree (rest, exercise, stenosis, ...). Results are stored on the node.

/** A straight-tube segment of a tree. `length` may differ from the chord when it stands for a curve. */
interface TreeSegment {
  a: Int;
  b: Int;
  radius: Mm;
  length: Mm;
}

/** A vessel tree: nodes in RAS millimetres, segments between nodes, one inlet, many outlets. */
class VesselTree extends SceneNode {
  static type = "vesseltree";

  /** The volume or segmentation the centrelines were extracted from. */
  source?: Ref<SceneNode>;
  nodes: Vec3[] = [];
  segments: TreeSegment[] = [];
  inlet: Int = 0;
  outlets: Int[] = [];
  /** Plain-number summary for display: segment count and outlet count. */
  get segmentCount(): Int {
    return this.segments.length;
  }
}

/** One physiological scenario run on a vessel tree. */
class FlowScenario extends SceneNode {
  static type = "flowscenario";

  tree?: Ref<VesselTree>;
  viscosity: number = 0.0035;
  /** Cardiac period in seconds before any heart-rate scale. */
  period: number = 0.8;
  /** Inflow samples over one period, mm^3/s. */
  inflow: number[] = [];
  inflowScale: number = 1;
  heartRateScale: number = 1;
  distalResistanceScale: number = 1;
  stenoses: { segment: Int; lengthFraction: number; diameterReduction: number }[] = [];
  /** Filled in by the solver: meanInletPressure, systolicInletPressure, diastolicInletPressure, meanOutletFlow. */
  results?: Record<string, unknown>;

  /** Narrow a segment of the tree by a centred fraction of its length, reducing its diameter by a fraction. */
  addStenosis(segment: Int, lengthFraction: number, diameterReduction: number): void {
    this.stenoses.push({ segment, lengthFraction, diameterReduction });
  }
}
