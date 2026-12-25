// What every type definition can use. This file is given to the checker ahead of the definitions,
// and it is the whole vocabulary: there are no imports.
//
// A node type is a class that extends SceneNode. Its instances are handles: they hold no data.
//   reading a field      reads the node in the scene
//   assigning a field    writes a `patch` op
//   calling a method that returns nothing    writes a `cmd` op, which runs the method body on
//                        every peer; inside the body, `this` changes the node directly
//   a method that returns a value, or a getter, is a query and runs where it is called

/** A whole number. */
type Int = number;
/** A length in millimetres. */
type Mm = number;
/** A point or direction in patient space (RAS, millimetres). */
type Vec3 = [number, number, number];
/** Red, green, blue, opacity, each 0 to 1. */
type Rgba = [number, number, number, number];
/** A 4x4 matrix as 16 numbers, row by row. */
type Matrix4 = number[];
/** A link to another node, kept in this node's `refs`. Reads as undefined once the target is deleted. */
type Ref<T extends SceneNode> = T | undefined;
/** The class of a node type. */
type NodeClass<T extends SceneNode = SceneNode> = (abstract new (...a: never[]) => T) & { readonly type?: string };

/** Voxel data kept outside the node as content-addressed chunks. @mrson bulk-zarr */
interface ZarrRef {
  shape: [Int, Int, Int];
  chunks: [Int, Int, Int];
  chunkGrid: [Int, Int, Int];
  dtype: string;
  bytes?: number | string;
  chunkHashes?: Record<string, string>;
  dir?: string;
  dataset?: string;
}

declare const console: { log(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };

/** The scene a node lives in. */
interface Scene {
  /** Make a node. Fields left out take the defaults written in the class. */
  create<T extends SceneNode>(type: NodeClass<T>, fields?: Record<string, unknown>): T;
  /** The node with this id, as its most specific class. */
  get(id: string): SceneNode | undefined;
  /** Every node of this class, subclasses included. */
  all<T extends SceneNode>(type: NodeClass<T>): T[];
}

/** The root of every node type.
 *
 *  A class that introduces a node type known to every peer names it: `static type = "markup"`.
 *  A subclass without that line keeps its parent's type and is told apart by `subtype` (its class
 *  name), so a peer that has never seen the subclass still reads the node as its parent. */
declare class SceneNode {
  readonly id: string;
  readonly type: string;
  readonly subtype: string | undefined;
  /** False once the node has been deleted. Reading a field of a deleted node is an error. */
  readonly exists: boolean;
  readonly scene: Scene;
  name?: string;
  /** Remove the node from the scene. */
  delete(): void;
  /** Call back after every change to this node, and once, with `exists` false, when it is deleted. */
  observe(changed: (node: this) => void): () => void;
  /** The node's data as stored. */
  toJSON(): Record<string, unknown>;
}
