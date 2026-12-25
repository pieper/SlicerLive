/// <reference path="../../../../../prelude.d.ts" />

/** A tetrahedral soft body: a hyperelastic (corotational) solid simulated on the GPU. SI units. */
class SoftBody extends SceneNode {
  static type = "softBody";

  /** Young's modulus in pascals. */
  youngsModulus: number = 1e5;
  poissonRatio: number = 0.3;
  /** Density in kg/m^3. */
  density: number = 1000;
  /** Node indices held fixed. */
  pinned: Int[] = [];
  /** The segmentation the mesh was voxel-meshed from. */
  segmentation?: Ref<Segmentation>;
  /** The label value of the segment that was meshed. */
  label?: Int;
  /** Or the mesh node it was built from. */
  sourceMesh?: Ref<SceneNode>;
  gravity: Vec3 = [0, 0, -9.81];
  damping: number = 0.5;
  /** Rest positions and tetrahedra (4 node indices each) as stored chunks, for the viewer. */
  nodeCount: Int = 0;
  tetCount: Int = 0;
  visible: boolean = true;
  color?: Rgba;
  /** Height of the rigid frictionless ground plane, in metres. */
  groundZ?: number;

  /** Hold these nodes fixed. */
  pin(nodes: Int[]): void {
    for (const n of nodes) if (!this.pinned.includes(n)) this.pinned.push(n);
  }

  /** Release these nodes. */
  unpin(nodes: Int[]): void {
    this.pinned = this.pinned.filter((n) => !nodes.includes(n));
  }

  /** Lame parameter lambda in pascals. */
  get lameLambda(): number {
    const E = this.youngsModulus, nu = this.poissonRatio;
    return E * nu / ((1 + nu) * (1 - 2 * nu));
  }

  /** Shear modulus in pascals. */
  get shearModulus(): number {
    return this.youngsModulus / (2 * (1 + this.poissonRatio));
  }
}

/** A soft body shown in the viewer: how its surface is drawn. */
class SoftBodyDisplay extends SceneNode {
  static type = "softBodyDisplay";

  body?: Ref<SoftBody>;
  visible: boolean = true;
  color: Rgba = [0.9, 0.5, 0.45, 1];
  showTets: boolean = false;
}
