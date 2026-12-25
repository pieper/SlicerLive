/// <reference path="../../../../prelude.d.ts" />

/** An ordered set of states for one field of a node, keyed by an index (usually time): the scene
 *  form of Slicer's vtkMRMLSequenceNode, with the semantics of render/sequence.ts.
 *  Index values are strings even when numeric, as in Slicer. Item i is the value the proxy node's
 *  field takes at indexValues[i]; the browser hands it to the proxy's `proxyCommand`. */
class Sequence extends SceneNode {
  static type = "sequence";

  indexName: string = "time";
  indexUnit: string = "s";
  indexType: "numeric" | "text" = "numeric";
  numericIndexValueTolerance: number = 0.001;
  /** The command of the proxy node that takes one item, e.g. "setCoordinates". */
  proxyCommand: string = "";
  indexValues: string[] = [];
  /** One item per index value: name to number (coordinate values, muscle activations). */
  values: Record<string, number>[] = [];
  /** Where the items came from. */
  source?: string;

  /** Add or replace the item at an index value; numeric indices stay sorted. */
  setDataNodeAtValue(value: Record<string, number>, indexValue: string): void {
    const at = this.itemNumberFromIndexValue(indexValue, true);
    if (at >= 0) { this.values[at] = value; return; }
    let i = this.indexValues.length;
    if (this.indexType === "numeric") {
      const v = parseFloat(indexValue);
      i = 0;
      while (i < this.indexValues.length && parseFloat(this.indexValues[i]) < v) i++;
    }
    this.indexValues.splice(i, 0, indexValue);
    this.values.splice(i, 0, value);
  }

  get numberOfDataNodes(): Int {
    return this.indexValues.length;
  }

  /** The item at an index value, or -1. Without `exact`, the item just before the value. */
  itemNumberFromIndexValue(indexValue: string, exact?: boolean): Int {
    const n = this.indexValues.length;
    if (this.indexType !== "numeric") return this.indexValues.indexOf(indexValue);
    const v = parseFloat(indexValue);
    for (let i = 0; i < n; i++) if (Math.abs(parseFloat(this.indexValues[i]) - v) <= this.numericIndexValueTolerance) return i;
    if (exact || n === 0) return -1;
    let best = 0;
    for (let i = 0; i < n; i++) { if (parseFloat(this.indexValues[i]) <= v) best = i; else break; }
    return best;
  }
}

/** Steps a set of synchronized sequences together and says which item is current: the scene form
 *  of vtkMRMLSequenceBrowserNode. sequences[0] is the master; sequences[i] drives proxies[i]. */
class SequenceBrowser extends SceneNode {
  static type = "sequenceBrowser";

  sequences: Ref<Sequence>[];
  /** The node each sequence writes into, in the same order as `sequences`. */
  proxies: Ref<SceneNode>[];
  /** The current item, as an ordinal into the master sequence. */
  selectedItemNumber: Int = 0;
  playbackActive: boolean = false;
  playbackRateFps: number = 30;
  playbackLooped: boolean = true;
  playbackItemSkippingEnabled: boolean = true;

  setSelectedItemNumber(item: Int): void {
    const n = this.numberOfItems;
    if (n === 0) { this.selectedItemNumber = 0; return; }
    this.selectedItemNumber = this.playbackLooped ? ((item % n) + n) % n : Math.min(n - 1, Math.max(0, item));
  }

  selectNextItem(step?: Int): void {
    this.setSelectedItemNumber(this.selectedItemNumber + (step === undefined ? 1 : step));
  }

  play(fps?: number): void {
    if (fps !== undefined) this.playbackRateFps = fps;
    this.playbackActive = true;
  }

  pause(): void {
    this.playbackActive = false;
  }

  get numberOfItems(): Int {
    const m = this.sequences[0];
    return m ? m.numberOfDataNodes : 0;
  }

  /** The master's index value at the current item, e.g. the time in seconds. */
  get selectedIndexValue(): string {
    const m = this.sequences[0];
    return m ? (m.indexValues[this.selectedItemNumber] ?? "") : "";
  }
}
