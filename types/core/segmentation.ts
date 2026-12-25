/// <reference path="../prelude.d.ts" />

interface Segment {
  /** What indexes the labelmap: the segment's identity. */
  labelValue: Int;
  name: string;
  id?: string;
  color?: number[];
  visible?: boolean;
  opacity?: number;
}

/** A labelmap and the list of segments it holds. */
class Segmentation extends SceneNode {
  static type = "segmentation";

  segments: Segment[] = [];
  dims?: [Int, Int, Int];
  ijkToRAS?: Matrix4;
  zarr?: ZarrRef;
  visible: boolean = true;
  visible3D?: boolean;
  opacity?: number;
  fill2D?: Record<string, unknown>;
  outline2D?: Record<string, unknown>;

  /** The segment with this label value. */
  segment(labelValue: Int): Segment | undefined {
    return this.segments.find((s) => s.labelValue === labelValue);
  }

  setSegmentVisible(labelValue: Int, visible: boolean): void {
    const s = this.segments.find((x) => x.labelValue === labelValue);
    if (!s) throw new RangeError(`${this.id} has no segment ${labelValue}`);
    s.visible = visible;
  }

  renameSegment(labelValue: Int, name: string): void {
    const s = this.segments.find((x) => x.labelValue === labelValue);
    if (!s) throw new RangeError(`${this.id} has no segment ${labelValue}`);
    s.name = name;
  }
}
