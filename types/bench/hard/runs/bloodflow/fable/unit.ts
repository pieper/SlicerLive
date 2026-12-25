/** One rigid straight tube of a vessel tree, between two of its nodes. */
interface VesselSegment {
  a: Int;
  b: Int;
  /** Lumen radius. */
  radius: Mm;
  /** Length along the vessel, which may exceed the distance between the end nodes. */
  length: Mm;
}

/** A centreline polyline with the lumen radius at each point, as extracted from an image. */
interface VesselBranch {
  points: Vec3[];
  radii: Mm[];
}

/** A stenosis: a centred fraction of a segment's length narrowed by a fraction of its diameter. */
interface Stenosis {
  segment: Int;
  lengthFraction: number;
  diameterReduction: number;
}

/** A three-element Windkessel (or, with C = 0, a plain resistance) at one outlet of the tree. */
interface OutletModel {
  node: Int;
  /** Proximal resistance, Pa.s/mm^3. */
  Rp: number;
  /** Compliance, mm^3/Pa. */
  C: number;
  /** Distal resistance, Pa.s/mm^3. */
  Rd: number;
  /** Distal pressure, Pa. */
  pressure: number;
}

/** What a scenario computed, at the periodic state. Pressures in Pa, flows in mm^3/s. */
interface FlowResults {
  meanInletPressure: number;
  systolicInletPressure: number;
  diastolicInletPressure: number;
  meanOutletFlow: number[];
  /** Optional waveforms over one period. */
  t?: number[];
  inletPressure?: number[];
  outletFlow?: number[][];
}

/** A vessel tree: nodes joined by rigid tubes, one inlet and the outlets. */
class VesselTree extends SceneNode {
  static type = "vesselTree";

  /** Node positions, RAS millimetres. */
  nodes: Vec3[] = [];
  segments: VesselSegment[] = [];
  inlet: Int = 0;
  outlets: Int[] = [];
  /** The centrelines the tree was reduced from, where it came from an image. */
  branches?: VesselBranch[];
  /** The seed the extraction started from. */
  seed?: Vec3;
  /** The volume (CT angiogram) the tree was extracted from. */
  volume?: Ref<SceneNode>;
  /** The segmentation of the lumen it came from, if any. */
  segmentation?: Ref<Segmentation>;
  visible: boolean = true;
  color?: Rgba;

  /** Add a node and return nothing; its index is `nodes.length - 1` afterwards. */
  addNode(position: Vec3): void {
    this.nodes.push(position);
  }

  /** Join two nodes by a tube. Without a length, the straight distance is used. */
  addSegment(a: Int, b: Int, radius: Mm, length?: Mm): void {
    const p = this.nodes[a], q = this.nodes[b];
    if (!p || !q) throw new RangeError(`${this.id} has no node ${p ? b : a}`);
    if (!(radius > 0)) throw new RangeError("A segment needs a positive radius.");
    this.segments.push({ a, b, radius, length: length ?? Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) });
  }

  setRadius(segment: Int, radius: Mm): void {
    const s = this.segments[segment];
    if (!s) throw new RangeError(`${this.id} has no segment ${segment}`);
    if (!(radius > 0)) throw new RangeError("A segment needs a positive radius.");
    s.radius = radius;
  }

  /** Summed segment length, in millimetres. */
  get totalLength(): Mm {
    let sum = 0;
    for (const s of this.segments) sum += s.length;
    return sum;
  }

  /** Poiseuille resistance of one segment, Pa.s/mm^3. */
  resistance(segment: Int, viscosity: number): number {
    const s = this.segments[segment];
    if (!s) throw new RangeError(`${this.id} has no segment ${segment}`);
    return 8 * viscosity * s.length / (Math.PI * Math.pow(s.radius, 4));
  }
}

/** One physiological scenario simulated on a vessel tree, and its results. */
class FlowScenario extends SceneNode {
  static type = "flowScenario";

  /** The tree the flow is simulated in. */
  tree?: Ref<VesselTree>;
  /** Multiplies the inflow. */
  inflowScale: number = 1;
  /** Divides the period. */
  heartRateScale: number = 1;
  /** Multiplies every distal resistance. */
  distalResistanceScale: number = 1;
  stenoses: Stenosis[] = [];
  /** Blood viscosity, Pa.s. */
  viscosity: number = 0.0035;
  /** Blood density, g/mm^3. */
  density: number = 0.00106;
  /** Length of one heart beat at rest, seconds. */
  period: number = 1;
  /** Inflow samples evenly spaced over one period, mm^3/s. */
  inflow: number[] = [];
  outletModels: OutletModel[] = [];
  status: "pending" | "running" | "done" | "failed" = "pending";
  /** What the solver computed: a FlowResults. Kept open so other solvers can add to it. */
  results?: Record<string, unknown>;

  /** Narrow a centred fraction of a segment's length by a fraction of its diameter. */
  addStenosis(segment: Int, lengthFraction: number, diameterReduction: number): void {
    this.stenoses.push({ segment, lengthFraction, diameterReduction });
    this.results = undefined;
    this.status = "pending";
  }

  removeStenosis(index: Int): void {
    this.stenoses.splice(index, 1);
    this.results = undefined;
    this.status = "pending";
  }

  clearStenoses(): void {
    this.stenoses = [];
    this.results = undefined;
    this.status = "pending";
  }

  /** Store what the solver computed. */
  setResults(results: Record<string, unknown>): void {
    this.results = results;
    this.status = "done";
  }

  /** Systolic minus diastolic inlet pressure, Pa, or 0 before the scenario has run. */
  get pulsePressure(): number {
    const r = this.results as FlowResults | undefined;
    return r ? r.systolicInletPressure - r.diastolicInletPressure : 0;
  }
}
