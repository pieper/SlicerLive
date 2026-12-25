/** A tetrahedral mesh: the geometry a soft body is simulated on. Bulk arrays live outside the node. */
class TetMesh extends SceneNode {
  static type = "tetMesh";

  /** 4 for linear tetrahedra, 10 for quadratic. */
  nodesPerTet: Int = 4;
  nodeCount: Int = 0;
  tetCount: Int = 0;
  /** Rest positions, RAS millimetres, 3 numbers per node (small meshes inline; large ones by `positionsRef`). */
  positions?: number[];
  /** Node indices, `nodesPerTet` per tetrahedron. */
  tets?: Int[];
  /** Content hash or URL of a Float32 positions blob / Uint32 tets blob, when not inline. */
  positionsRef?: string;
  tetsRef?: string;
  /** Triangles of the boundary surface (node indices), what a viewer draws. */
  surface?: Int[];
  /** The segmentation and segment this mesh was built from. */
  segmentation?: Ref<Segmentation>;
  segment?: Int;
  /** Voxels merged per mesh cell along each axis when the mesh was built. */
  coarsen: Int = 1;
  visible: boolean = true;
}

/** A deformable body: a tetrahedral FEM model with a co-rotational material, stepped on the GPU. */
class SoftBody extends SceneNode {
  static type = "softBody";

  /** Young's modulus in pascals. */
  youngsModulus: number = 5000;
  poissonRatio: number = 0.45;
  /** Density in kg/m³. */
  density: number = 1000;
  /** Mass-proportional damping rate, 1/s. */
  damping: number = 1;
  /** Gravity in RAS, m/s². */
  gravity: Vec3 = [0, 0, -9.81];
  /** Nodes held at their rest position, sorted, no repeats. */
  pinned: Int[] = [];
  /** A rigid frictionless floor at this RAS height (mm); none when undefined. */
  groundZ?: Mm;

  /** The labelmap this body was meshed from, and which segment of it. */
  segmentation?: Ref<Segmentation>;
  segment?: Int;
  /** The mesh being simulated. */
  mesh?: Ref<TetMesh>;

  /** Simulation clock. */
  running: boolean = false;
  timeStep: number = 0.001;
  time: number = 0;
  /** Current displacements (mm, 3 per node) for a viewer; large bodies publish `displacementsRef` instead. */
  displacements?: number[];
  displacementsRef?: string;

  visible: boolean = true;
  color: Rgba = [0.85, 0.55, 0.5, 1];
  opacity: number = 1;

  /** Hold these nodes at their rest position. */
  pin(nodes: Int[]): void {
    const set = new Set(this.pinned);
    for (const n of nodes) {
      if (!Number.isInteger(n) || n < 0) throw new RangeError(`${this.id}: ${n} is not a node index`);
      set.add(n);
    }
    this.pinned = [...set].sort((a, b) => a - b);
  }

  /** Release these nodes. */
  unpin(nodes: Int[]): void {
    const drop = new Set(nodes);
    this.pinned = this.pinned.filter((n) => !drop.has(n));
  }

  unpinAll(): void {
    this.pinned = [];
  }

  /** Change the material; refuses values the solver cannot use. */
  setMaterial(youngsModulus: number, poissonRatio: number, density: number): void {
    if (!(youngsModulus > 0) || !(density > 0)) throw new RangeError("Young's modulus and density must be positive.");
    if (!(poissonRatio > -1 && poissonRatio < 0.5)) throw new RangeError("Poisson's ratio must be between -1 and 0.5.");
    this.youngsModulus = youngsModulus;
    this.poissonRatio = poissonRatio;
    this.density = density;
  }

  start(): void {
    this.running = true;
  }

  stop(): void {
    this.running = false;
  }

  /** Back to rest. */
  reset(): void {
    this.running = false;
    this.time = 0;
    this.displacements = undefined;
    this.displacementsRef = undefined;
  }

  isPinned(node: Int): boolean {
    return this.pinned.includes(node);
  }

  /** Shear modulus (Pa). */
  get shearModulus(): number {
    return this.youngsModulus / (2 * (1 + this.poissonRatio));
  }

  /** Bulk modulus (Pa). */
  get bulkModulus(): number {
    return this.youngsModulus / (3 * (1 - 2 * this.poissonRatio));
  }
}
