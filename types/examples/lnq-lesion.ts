/** One lymph node in an LNQ review: a line along its long axis, and the reviewer's verdict. */
class LnqLesion extends Markup {
  status: "unreviewed" | "accepted" | "rejected" = "unreviewed";
  /** The reviewer's note. */
  comment?: string;
  /** The segmentation this lesion was measured on. */
  segmentation?: Ref<Segmentation>;
  /** The label value of this lesion's segment in it. */
  segment?: Int;

  /** A lesion is a single line, so it takes two points and no more. */
  override addControlPoint(position: Vec3, label?: string): void {
    if (this.controlPoints.length >= 2) throw new RangeError("A lesion is one line: it already has two points.");
    super.addControlPoint(position, label);
    this.markupType = "line";
  }

  accept(comment?: string): void {
    this.status = "accepted";
    if (comment !== undefined) this.comment = comment;
  }

  reject(comment: string): void {
    this.status = "rejected";
    this.comment = comment;
  }

  /** Long-axis diameter in millimetres, or 0 until both ends are placed. */
  get diameter(): Mm {
    return this.controlPoints.length === 2 ? this.length : 0;
  }

  /** Enlarged by the usual 10 mm rule. */
  get enlarged(): boolean {
    return this.diameter >= 10;
  }
}
