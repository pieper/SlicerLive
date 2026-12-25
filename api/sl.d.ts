// The SlicerLive scripting API: one global, `sl`.
//
//   import { sl } from "./slicerlive.js";
//
// Layout is your HTML and CSS. `sl.view(el, kind)` puts a view in any element, `sl.load(...)`
// fills every view, and the handles (`sl.volume`, `sl.segmentation`) change what they show.
// All positions are RAS millimetres. Slices display in radiological convention.
// A misspelt name or a bad value throws an error that lists the valid ones.

export type Vec3 = [number, number, number];
export type ViewKind = "axial" | "coronal" | "sagittal" | "3d";
export type Tool = "scroll" | "windowLevel" | "zoom" | "pan";

export interface Sl {
  /** Put a view in `el`. It fills the element and follows its size. One view of each kind per page. */
  view(el: HTMLElement, kind: ViewKind, options?: ViewOptions): View;
  readonly views: readonly View[];

  /** Load images (and their segmentation) into every view. Resolves when it is drawn. */
  load(source: Source, options?: { onProgress?: (p: Progress) => void }): Promise<void>;
  readonly loaded: boolean;

  /** The loaded image. Throws before the first load. */
  readonly volume: Volume;
  /** The loaded segmentation. `segments` is empty when the data has none. */
  readonly segmentation: Segmentation;

  /** The point all slice views pass through. Assigning jumps every view there. */
  focus: Vec3;
  jumpTo(ras: Vec3): void;
  /** What an unmodified left-drag does in a slice view. */
  tool: Tool;
  /** Refit slices, recentre and reframe the 3D camera. */
  reset(): void;
  camera: Camera;

  // Stock controls. Each fills `el` with plain DOM (class names start "sl-") and stays in
  // step with the scene. Leave one out and build your own from the handles above.
  segmentList(el: HTMLElement): void;
  windowLevel(el: HTMLElement, options?: { presets?: string[] }): void;
  layers(el: HTMLElement): void;
  /** Slice thumbnails and a progress bar while a load runs. */
  progress(el: HTMLElement): void;

  /** "load", "progress", "change" (detail.what says which part), "scene" (one arrived). */
  on(event: EventName, fn: (detail: any) => void): () => void;

  readonly scene: Scene;
  /** A plain-data summary of everything above, for checking work without a screenshot. */
  state(): object;

  readonly presets: { windowLevel: string[]; rendering: string[] };
  /** Lower levels, for what the handles do not cover. `lib.live` is the LiveScene every handle
   *  reads and writes (mrson nodes, `write(op)`, `subscribe`); `lib.views` is its views. */
  readonly gpu: { device: GPUDevice } | null;
  readonly lib: Record<string, unknown>;
}

export type EventName = "load" | "progress" | "change" | "scene";
export interface Progress { msg: string; frac?: number }

export interface ViewOptions {
  /** Corner label. Default: the view's name. `false` for none. */
  label?: string | false;
  /** 3D only: floating name cards on the segments. Default false. */
  segmentLabels?: boolean;
}
export interface View {
  readonly el: HTMLElement;
  readonly kind: ViewKind;
  maximized: boolean;
  /** Where a RAS point falls in this view, in CSS pixels from its top-left; null if behind. */
  toScreen(ras: Vec3): { x: number; y: number } | null;
  /** Slice views only: the RAS point under a CSS-pixel position. */
  toRAS(x: number, y: number): Vec3;
}

export type Source =
  /** One series from the NCI Imaging Data Commons public buckets, by its crdc series uuid. */
  | { idc: IdcSeries }
  /** A random series with a segmentation, optionally from one IDC collection. */
  | { random: true; collection?: string; manifest?: string }
  /** Arrays you already have. `ijkToRAS` is a row-major 4x4. */
  | { volume: VolumeData; segmentation?: object };
export interface IdcSeries {
  series: string;
  bucket?: string;
  segmentation?: string;
  segmentationBucket?: string;
  modality?: string;
  collection?: string;
  study?: string;
  description?: string;
}
export interface VolumeData {
  vol: Int16Array | Float32Array;
  dims: Vec3;
  ijkToRAS: number[];
  win: number;
  lev: number;
  modality?: string;
}

export interface Volume {
  window: number;
  level: number;
  /** Set window and level by name, e.g. "CT Lung" or just "lung". See sl.presets.windowLevel. */
  applyPreset(name: string): void;
  readonly range: [number, number];
  readonly dims: Vec3;
  readonly modality: string;
  /** The RAS box the image occupies. */
  readonly bounds: { min: Vec3; max: Vec3 };
  /** What was loaded: collection, description, licence, study. */
  readonly info: Record<string, string>;
  readonly rendering: Rendering;
}
/** The 3D volume rendering of the image. */
export interface Rendering {
  /** 0 hides it. */
  opacity: number;
  /** A name from sl.presets.rendering, or null for the plain grayscale rendering. */
  preset: string | null;
  /** Slides the transfer function along the intensity axis. */
  shift: number;
  /** Crop the rendering to a box. `cropBox` shows the box, with handles to drag. */
  crop: boolean;
  cropBox: boolean;
}

export interface Segmentation {
  readonly segments: readonly Segment[];
  /** Opacity of the 3D surfaces. 0 hides them. */
  opacity: number;
  /** Opacity of the colour drawn over the slices. */
  fill: number;
  /** Draw the slice overlay as outlines instead of filled regions. */
  outline: boolean;
  /** Show only one segment at full strength; the rest fade to `others` (default 0). */
  isolate(id: number, others?: number): void;
  showAll(): void;
  segment(id: number): Segment;
}
export interface Segment {
  readonly id: number;
  readonly name: string;
  /** r, g, b in 0..1 */
  readonly color: Vec3;
  readonly voxels: number;
  opacity: number;
  visible: boolean;
}

export interface Camera {
  position: Vec3;
  focalPoint: Vec3;
  viewUp: Vec3;
  viewAngle: number;
}

/** The scene as plain data: where the images come from and how they are shown. */
export interface Scene {
  toJSON(): SceneDoc;
  /** Load the images a document names, then show them as it describes. */
  load(doc: SceneDoc): Promise<void>;
  /** Apply only the display settings of a document to what is already loaded. */
  apply(doc: SceneDoc): void;
  /** Join a named group of pages (tabs or frames of this site). From then on the pages keep
   *  window/level, focus, camera and segment settings in step when they show the same images. */
  share(name?: string): void;
  /** Send this page's images and settings to the others in the group. */
  push(): void;
  readonly sharing: string | null;
}
export interface SceneDoc {
  format: "slicerlive-scene/0";
  source: Source | null;
  volume: { window: number; level: number; rendering: { opacity: number; preset: string | null; shift: number; crop: boolean; cropBox: boolean } };
  segmentation: { opacity: number; fill: number; outline: boolean; segments: { id: number; name: string; color: Vec3; opacity: number }[] };
  focus: Vec3;
  camera: Camera;
}
