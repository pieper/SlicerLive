/// <reference path="../prelude.d.ts" />

/** What the mouse does in the views. One per scene. Views and tools read `mode` to decide how to
 *  respond, which is why it is scene state and not kept inside a toolbar. */
class Interaction extends SceneNode {
  static type = "interaction";

  mode: "place" | "viewTransform" | "select" | "user" | "adjustWindowLevel" = "viewTransform";
  /** Stay in place mode after a point is placed. */
  placeModePersistence: boolean = false;
  /** The node that receives placed points. */
  placing?: Ref<Markup>;

  /** Start placing points into `target`. */
  startPlacing(target: Ref<Markup>, persistent?: boolean): void {
    this.mode = "place";
    this.placing = target;
    if (persistent !== undefined) this.placeModePersistence = persistent;
  }

  /** Leave place mode. */
  stopPlacing(): void {
    this.mode = "viewTransform";
    this.placing = undefined;
  }
}
