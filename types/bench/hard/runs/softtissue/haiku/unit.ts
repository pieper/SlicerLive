
/** A soft-tissue body: a linear-elastic-style material on a tetrahedral mesh built from a
 *  segmentation (or a box given by its size, in metres). Pinned nodes are fully clamped. */
class SoftBody extends SceneNode {
  static type = "softbody";

  /** Young's modulus, Pa. */
  youngsModulus: number = 10000;
  /** Poisson's ratio. */
  poissonRatio: number = 0.45;
  /** Mass density, kg/m^3. */
  density: number = 1000;
  /** Node indices held fixed (every component). */
  pinned: Int[] = [];
  /** Gravity, m/s^2. */
  gravity: Vec3 = [0, 0, -9.81];
  /** Mass-proportional damping rate, 1/s. */
  damping: number = 0;
  /** The segmentation this body was built from. */
  source?: Ref<Segmentation>;
  /** The segment (label value) within `source`. */
  segment?: Int;

  /** Clamp these nodes. */
  pin(nodes: Int[]): void {
    for (const n of nodes) if (!this.pinned.includes(n)) this.pinned.push(n);
  }

  /** Release these nodes. */
  unpin(nodes: Int[]): void {
    this.pinned = this.pinned.filter((n) => !nodes.includes(n));
  }
}
