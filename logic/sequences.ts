// sequences — Slicer's Sequences as a LiveScene feature: the node documents, the index arithmetic,
// and the logic that keeps proxy nodes in step with a sequence browser.
//
// What it ports (3D Slicer, Modules/Loadable/Sequences and Libs/MRML/Core):
//
//   vtkMRMLSequenceNode            → a `sequence` node document + the pure functions below
//     GetItemNumberFromIndexValue  → itemNumberFromIndexValue
//     GetInsertPosition            → insertPosition
//     SetDataNodeAtValue           → withDataNodeAtValue
//     RemoveDataNodeAtValue        → withoutDataNodeAtValue
//     UpdateIndexValue             → withIndexValueUpdated
//   vtkMRMLSequenceBrowserNode     → a `sequenceBrowser` node document
//     IsNodeCompatibleForBrowsing… → isCompatibleForBrowsing
//     SelectNextItem               → nextItemNumber
//   vtkSlicerSequencesLogic        → class SequencesLogic
//     UpdateProxyNodesFromSequences→ updateProxyNodesFromSequences (resolveSourceDataNode is its
//                                     missing-item decision table, split out so it can be tested)
//     UpdateSequencesFromProxyNodes→ updateSequencesFromProxyNodes
//     UpdateAllProxyNodes          → tick
//     AddSynchronizedNode          → addSynchronizedSequenceNode
//   vtkMRMLNode::CopyContent       → nodeContent / contentPatches
//
// How it sits in the architecture (docs/ARCHITECTURE-2026-08-02.md): a sequence and its browser
// are ordinary nodes in the LiveScene model. This logic is a subscriber of the `_changes` feed
// and a writer of ordinary `patch` ops, exactly like a Control — it holds no display state and
// talks to no renderer. Selecting an item is ONE small op on the browser; the proxy node then
// changes through `scene.write`, so every DisplayableManager, Control, recorder and LiveSync
// peer sees a proxy update the same way it sees any other node change. Nothing downstream has
// to know that sequences exist.
//
// A data node inside a sequence is stored INLINE in the item (`items[i].node`), the way Slicer
// keeps it in the sequence's private scene: it is not addressable in the main scene, has no id
// of its own, and cannot collide with a scene node. Its bulk goes through the usual blob refs.
//
// Deliberate differences from Slicer, each one small:
//   - Playback carries the fractional item forward, as Slicer does since Slicer/Slicer#9403
//     (issue #9361). Before that fix Slicer rounded and restarted its clock on every advance, and
//     played at about twice the requested rate; that behaviour is not reproduced.
//   - A place plays back only the browsers whose playback it started (or all of them when it is
//     constructed with authority "all"), and yields when a peer turns out to be advancing the
//     same browser, so two synchronized places do not both drive it.
//   - Recording (RecordingActive / SaveProxyNodesState) is not ported; the flags are carried so
//     a scene round-trips.
//   - "Default node" (CreateNodeInstance) content comes from a small per-type table, since a
//     node document has no constructor.

import type { MrsonNode } from "../render/mrson.ts";
import type { Op, Role } from "../render/liveops.ts";
import type { Change, LiveScene } from "../render/livescene.ts";

// ── node documents ──────────────────────────────────────────────────────────

export type IndexType = "numeric" | "text";

export type MissingItemMode =
  | "createFromPrevious" | "createFromDefault" | "setToDefault" | "ignore" | "displayHidden";

/** A data node held inside a sequence: a node document without identity. */
export interface DataNode { type: string; [key: string]: unknown }

export interface SequenceItem { index: string; node: DataNode }

/** The index description every lookup needs (a subset of the `sequence` node fields). */
export interface SequenceIndex {
  indexType?: IndexType;
  numericIndexValueTolerance?: number;
}

/** `sequence` node (vtkMRMLSequenceNode). */
export interface SequenceNode extends MrsonNode, SequenceIndex {
  type: "sequence";
  indexName?: string;
  indexUnit?: string;
  items: SequenceItem[];
}

/** One entry of a browser's synchronized-sequence list (Slicer's SynchronizationProperties plus
 *  the two node references it is keyed by). */
export interface SynchronizedSequence {
  sequence: string;
  proxy?: string | null;
  playback?: boolean;
  recording?: boolean;
  overwriteProxyName?: boolean;
  saveChanges?: boolean;
  missingItemMode?: MissingItemMode;
}

/** `sequenceBrowser` node (vtkMRMLSequenceBrowserNode). `sequences[0]` is the master. */
export interface SequenceBrowserNode extends MrsonNode {
  type: "sequenceBrowser";
  sequences: SynchronizedSequence[];
  selectedItemNumber?: number;
  playbackActive?: boolean;
  playbackRateFps?: number;
  playbackLooped?: boolean;
  playbackItemSkippingEnabled?: boolean;
  recordingActive?: boolean;
  indexDisplayMode?: "indexValue" | "itemNumber";
}

/** Slicer's defaults (vtkMRMLSequenceNode / vtkMRMLSequenceBrowserNode constructors). */
export const SEQUENCE_DEFAULTS = {
  indexName: "time",
  indexUnit: "s",
  indexType: "numeric" as IndexType,
  numericIndexValueTolerance: 0.001,
};
export const BROWSER_DEFAULTS = {
  selectedItemNumber: -1,
  playbackActive: false,
  playbackRateFps: 10,
  playbackLooped: true,
  playbackItemSkippingEnabled: true,
  recordingActive: false,
  indexDisplayMode: "indexValue" as const,
};
export const SYNCHRONIZATION_DEFAULTS = {
  playback: true,
  recording: false,
  overwriteProxyName: false,
  saveChanges: false,
  missingItemMode: "createFromPrevious" as MissingItemMode,
};

// ── index arithmetic (vtkMRMLSequenceNode) ──────────────────────────────────

/** C `atof`: a string that does not start with a number is 0, not NaN. */
function atof(s: string): number {
  const v = parseFloat(s);
  return Number.isNaN(v) ? 0 : v;
}

const indexTypeOf = (s: SequenceIndex): IndexType => s.indexType ?? SEQUENCE_DEFAULTS.indexType;
const toleranceOf = (s: SequenceIndex): number =>
  s.numericIndexValueTolerance ?? SEQUENCE_DEFAULTS.numericIndexValueTolerance;

/** GetItemNumberFromIndexValue. -1 when not found. For a numeric index a value within the
 *  tolerance of an item matches it; with `exactMatchRequired` false a value between two items
 *  returns the EARLIER one and a value outside the range returns the nearest end. A text index
 *  matches by string equality only. */
export function itemNumberFromIndexValue(
  items: readonly { index: string }[],
  indexValue: string,
  index: SequenceIndex = {},
  exactMatchRequired = true,
): number {
  const n = items.length;
  if (n === 0) return -1;
  if (indexTypeOf(index) === "numeric") {
    const tol = toleranceOf(index);
    let lower = 0;
    let upper = n - 1;
    const v = atof(indexValue);
    const lowerValue = atof(items[lower].index);
    const upperValue = atof(items[upper].index);
    if (v <= lowerValue + tol) {
      return v < lowerValue - tol && exactMatchRequired ? -1 : lower;
    }
    if (v >= upperValue - tol) {
      return v > upperValue + tol && exactMatchRequired ? -1 : upper;
    }
    while (upper - lower > 1) {
      const middle = Math.floor((lower + upper) / 2);
      const middleValue = atof(items[middle].index);
      if (Math.abs(v - middleValue) <= tol) return middle;
      if (v > middleValue) lower = middle;
      if (v < middleValue) upper = middle;
    }
    if (!exactMatchRequired) return lower;
  }
  for (let i = 0; i < n; i++) if (items[i].index === indexValue) return i;
  return -1;
}

/** GetInsertPosition: a numeric index stays sorted; a text index appends. */
export function insertPosition(
  items: readonly { index: string }[],
  indexValue: string,
  index: SequenceIndex = {},
): number {
  if (indexTypeOf(index) !== "numeric" || items.length === 0) return items.length;
  const itemNumber = itemNumberFromIndexValue(items, indexValue, index, false);
  return atof(indexValue) < atof(items[itemNumber].index) ? itemNumber : itemNumber + 1;
}

/** SetDataNodeAtValue: the items with `item` stored at its index value — replacing the item that
 *  matches it, or inserted at the sorted position. Returns a new array; the input is not changed. */
export function withDataNodeAtValue<T extends { index: string }>(
  items: readonly T[],
  item: T,
  index: SequenceIndex = {},
): T[] {
  const out = items.slice();
  const at = itemNumberFromIndexValue(out, item.index, index, true);
  if (at >= 0) out[at] = { ...item, index: out[at].index };   // Slicer keeps the stored index string
  else out.splice(insertPosition(out, item.index, index), 0, item);
  return out;
}

/** RemoveDataNodeAtValue. Returns the input array itself when nothing matches. */
export function withoutDataNodeAtValue<T extends { index: string }>(
  items: readonly T[],
  indexValue: string,
  index: SequenceIndex = {},
): readonly T[] {
  const at = itemNumberFromIndexValue(items, indexValue, index, true);
  if (at < 0) return items;
  const out = items.slice();
  out.splice(at, 1);
  return out;
}

/** UpdateIndexValue: rename one item's index value; a numeric index is re-sorted. Returns null
 *  when the old value is not present or the new one already is (Slicer returns false). */
export function withIndexValueUpdated<T extends { index: string }>(
  items: readonly T[],
  oldIndexValue: string,
  newIndexValue: string,
  index: SequenceIndex = {},
): T[] | null {
  if (oldIndexValue === newIndexValue) return items.slice();
  const at = itemNumberFromIndexValue(items, oldIndexValue, index, true);
  if (at < 0) return null;
  if (itemNumberFromIndexValue(items, newIndexValue, index, true) >= 0) return null;
  const out = items.slice();
  const moved = { ...out[at], index: newIndexValue };
  if (indexTypeOf(index) === "numeric") {
    out.splice(at, 1);
    out.splice(insertPosition(out, newIndexValue, index), 0, moved);
  } else {
    out[at] = moved;
  }
  return out;
}

// ── browser arithmetic (vtkMRMLSequenceBrowserNode) ─────────────────────────

/** IsNodeCompatibleForBrowsing: two sequences can share a browser when their index name, unit
 *  and type are equal. */
export function isCompatibleForBrowsing(
  master: Pick<SequenceNode, "indexName" | "indexUnit" | "indexType">,
  other: Pick<SequenceNode, "indexName" | "indexUnit" | "indexType">,
): boolean {
  const name = (s: typeof master) => s.indexName ?? SEQUENCE_DEFAULTS.indexName;
  const unit = (s: typeof master) => s.indexUnit ?? SEQUENCE_DEFAULTS.indexUnit;
  return name(master) === name(other) && unit(master) === unit(other) &&
    indexTypeOf(master) === indexTypeOf(other);
}

/** SelectNextItem. Past either end a looped browser wraps; an unlooped one rewinds to the end it
 *  started from and stops playback. With nothing selected the first item is selected whatever
 *  the increment. Returns -1 for an empty browser. */
export function nextItemNumber(
  selectedItemNumber: number,
  numberOfItems: number,
  selectionIncrement = 1,
  playbackLooped = true,
): { selectedItemNumber: number; stopPlayback: boolean } {
  if (numberOfItems <= 0) return { selectedItemNumber: -1, stopPlayback: false };
  if (selectedItemNumber < 0) return { selectedItemNumber: 0, stopPlayback: false };
  let i = selectedItemNumber + selectionIncrement;
  let stopPlayback = false;
  if (i >= numberOfItems) {
    if (playbackLooped) i = i % numberOfItems;
    else { stopPlayback = true; i = 0; }
  } else if (i < 0) {
    if (playbackLooped) i = ((i % numberOfItems) + numberOfItems) % numberOfItems;
    else { stopPlayback = true; i = numberOfItems - 1; }
  }
  return { selectedItemNumber: i, stopPlayback };
}

/** The proxy name Slicer writes when OverwriteProxyName is on:
 *  `<sequence name> [<indexName>=<value><unit>]`, or `[<item>/<count>]` in item-number mode. */
export function proxyNodeName(
  sequence: Pick<SequenceNode, "name" | "indexName" | "indexUnit"> & { items: readonly unknown[] },
  indexValue: string,
  selectedItemNumber: number,
  indexDisplayMode: "indexValue" | "itemNumber" = "indexValue",
): string {
  const base = sequence.name ?? "";
  if (indexDisplayMode === "itemNumber") return `${base} [${selectedItemNumber + 1}/${sequence.items.length}]`;
  const indexName = sequence.indexName ?? SEQUENCE_DEFAULTS.indexName;
  const unit = sequence.indexUnit ?? SEQUENCE_DEFAULTS.indexUnit;
  return `${base} [${indexName ? indexName + "=" : ""}${indexValue}${unit}]`;
}

// ── node content (vtkMRMLNode::CopyContent) ─────────────────────────────────

/** Keys that are a node's identity, graph position or bookkeeping — never copied between a
 *  sequence item and its proxy. CopyContent in Slicer likewise leaves the name, the attributes
 *  and every node reference alone: a proxy keeps its own parent transform and display nodes. */
export const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  "id", "type", "name", "frame", "refs", "source", "origin", "v", "class", "attrs", "viewRefs",
]);
/** Keys derived from content plus graph position; copying them would carry another node's
 *  position along. (`toWorld` of a transform depends on the proxy's own parent.) */
export const DERIVED_KEYS: ReadonlySet<string> = new Set(["toWorld"]);

/** The content fields of a node document, as [key, value] pairs. */
export function nodeContent(node: Record<string, unknown>): [string, unknown][] {
  return Object.entries(node).filter(([k]) => !IDENTITY_KEYS.has(k) && !DERIVED_KEYS.has(k));
}

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** CopyContent as a list of changes: the [key, value] pairs of `source` content that differ in
 *  `target`. Empty when the target already shows the source. */
export function contentPatches(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): [string, unknown][] {
  return nodeContent(source).filter(([k, v]) => !same(target[k], v));
}

/** Content of a freshly constructed node of each type — what Slicer gets from
 *  CreateNodeInstance(). Used by the "default" missing-item modes. Extend through
 *  SequencesLogic's `defaults` option. */
export const DEFAULT_CONTENT: Record<string, Record<string, unknown>> = {
  transform: { transformType: "linear", toParent: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
  markup: { controlPoints: [] },
};

// ── the missing-item decision (vtkSlicerSequencesLogic::UpdateProxyNodesFromSequences) ──────

export interface SourceDecision {
  /** The data node whose content the proxy should show; undefined leaves the proxy alone. */
  source?: DataNode;
  /** Set when the decision also adds an item to the sequence (only with saveChanges). */
  insert?: SequenceItem;
  /** displayHidden with no item: hide the proxy. */
  hide?: boolean;
}

/** Which data node a proxy shows for the master's `indexValue`, for every combination of
 *  saveChanges and missing-item mode. A line-for-line port of the branch structure in Slicer. */
export function resolveSourceDataNode(
  sequence: Pick<SequenceNode, "items" | "indexType" | "numericIndexValueTolerance">,
  sync: Pick<SynchronizedSequence, "saveChanges" | "missingItemMode">,
  indexValue: string,
  selectedItemNumber: number,
  proxy: Record<string, unknown> | undefined,
  defaults: Record<string, Record<string, unknown>> = DEFAULT_CONTENT,
): SourceDecision {
  const mode = sync.missingItemMode ?? SYNCHRONIZATION_DEFAULTS.missingItemMode;
  const items = sequence.items ?? [];
  const at = (exact: boolean): DataNode | undefined => {
    const i = itemNumberFromIndexValue(items, indexValue, sequence, exact);
    return i < 0 ? undefined : items[i].node;
  };
  const empty = (type: string): DataNode => ({ type, ...structuredClone(defaults[type] ?? {}) });
  const copy = (n: DataNode): DataNode => structuredClone(n);
  let source: DataNode | undefined;
  let insert: SequenceItem | undefined;

  if (sync.saveChanges) {
    if (items.length > 0) {
      source = at(true);
      if (!source) {
        if (mode === "createFromPrevious") {
          const previous = at(false);
          if (previous) { source = copy(previous); insert = { index: indexValue, node: source }; }
        } else {
          const first = items[0].node;
          if (mode === "createFromDefault") { source = empty(first.type); insert = { index: indexValue, node: source }; }
          else if (mode === "setToDefault") source = empty(first.type);
          else source = first;   // ignore / displayHidden: Slicer leaves the first item as source
        }
      }
    } else if (proxy && typeof proxy.type === "string" && selectedItemNumber >= 0) {
      // An empty sequence being edited through its proxy: the proxy seeds the first item.
      const type = proxy.type;
      if (mode === "createFromPrevious") {
        source = { type, ...structuredClone(Object.fromEntries(nodeContent(proxy))) };
        insert = { index: indexValue, node: source };
      } else if (mode === "createFromDefault") {
        source = empty(type); insert = { index: indexValue, node: source };
      } else if (mode === "setToDefault") {
        source = empty(type);
      }
      // ignore / displayHidden: the proxy is its own source, i.e. nothing changes.
    }
  } else if (mode === "createFromPrevious") {
    source = at(false);
  } else {
    source = at(true);
    if (!source && mode !== "ignore" && mode !== "displayHidden" && items.length > 0) {
      source = empty(items[0].node.type);
    }
  }
  if (!source) return mode === "displayHidden" ? { hide: true } : {};
  return insert ? { source, insert } : { source };
}

// ── playback clock ──────────────────────────────────────────────────────────

/** Whole items due after `elapsedSec` at `fps`, carrying the fraction forward in `clock.phase`
 *  so the average rate is exactly `fps` whatever the polling rate. */
export function playbackIncrement(clock: { phase: number }, elapsedSec: number, fps: number): number {
  clock.phase += Math.max(0, elapsedSec) * fps;
  const increment = Math.floor(clock.phase);
  clock.phase -= increment;
  return increment;
}

// ── SequencesLogic (vtkSlicerSequencesLogic) ────────────────────────────────

export interface SequencesLogicOptions {
  /** "local" (default): derive proxy state for changes this place made, and play back the
   *  browsers whose playback it started — the peer that made a change is the one that derives
   *  from it, and the derived proxy ops replicate like any other. "all": this place is the
   *  sequences authority for the scene and derives from every change (use it for a place whose
   *  peers do not run this logic, e.g. a viewer fed by a plain store). */
  authority?: "local" | "all";
  /** Role stamped on the ops this logic writes. Derived state is the lowest-priority writer. */
  role?: Role;
  /** Extra per-type default content for the "default" missing-item modes. */
  defaults?: Record<string, Record<string, unknown>>;
}

const isBrowser = (n: MrsonNode | undefined): n is SequenceBrowserNode => n?.type === "sequenceBrowser";
const isSequence = (n: MrsonNode | undefined): n is SequenceNode => n?.type === "sequence";

export class SequencesLogic {
  private readonly unsubscribe: () => void;
  private readonly authority: "local" | "all";
  private readonly role: Role;
  private readonly defaults: Record<string, Record<string, unknown>>;
  // Slicer's UpdateProxyNodesFromSequencesInProgress / UpdateSequencesFromProxyNodesInProgress.
  private readonly updating = new Set<string>();
  private readonly playing = new Set<string>();                    // browsers this place drives
  private readonly lastSelected = new Map<string, number>();
  private readonly clocks = new Map<string, { last: number; phase: number }>();

  // Declares this place's interest in the two node types, so a LiveSync peer is asked for them
  // (LiveScene.subscribedTypes is the union over scene.managers). It displays nothing.
  private readonly interest = { interestedTypes: ["sequence", "sequenceBrowser"] };

  constructor(readonly scene: LiveScene, options: SequencesLogicOptions = {}) {
    this.authority = options.authority ?? "local";
    this.role = options.role ?? "automated";
    this.defaults = { ...DEFAULT_CONTENT, ...(options.defaults ?? {}) };
    scene.managers.push(this.interest);
    this.unsubscribe = scene.subscribe((c) => this.onChange(c));
  }

  dispose(): void {
    this.unsubscribe();
    const i = this.scene.managers.indexOf(this.interest);
    if (i >= 0) this.scene.managers.splice(i, 1);
  }

  // ── reading ───────────────────────────────────────────────────────────────

  browsers(): SequenceBrowserNode[] {
    return [...this.scene.nodes.values()].filter(isBrowser);
  }
  browser(id: string): SequenceBrowserNode | undefined {
    const n = this.scene.nodes.get(id);
    return isBrowser(n) ? n : undefined;
  }
  sequence(id: string | null | undefined): SequenceNode | undefined {
    const n = id ? this.scene.nodes.get(id) : undefined;
    return isSequence(n) ? n : undefined;
  }
  /** Is this place the one advancing the browser's playback? */
  isDriving(browserId: string): boolean {
    const b = this.browser(browserId);
    return !!b?.playbackActive && (this.authority === "all" || this.playing.has(browserId));
  }
  /** GetMasterSequenceNode. */
  masterSequence(browserId: string): SequenceNode | undefined {
    return this.sequence(this.browser(browserId)?.sequences?.[0]?.sequence);
  }
  /** GetNumberOfItems: the master's item count. */
  numberOfItems(browserId: string): number {
    return this.masterSequence(browserId)?.items?.length ?? 0;
  }
  /** The master's index value at the selected item, or undefined when nothing is selected. */
  selectedIndexValue(browserId: string): string | undefined {
    const b = this.browser(browserId);
    return this.masterSequence(browserId)?.items?.[b?.selectedItemNumber ?? -1]?.index;
  }

  // ── writing: each verb is ordinary ops on the browser or sequence node ────

  private write(op: Record<string, unknown>, role?: Role): void {
    this.scene.write({ role: role ?? this.role, ...op } as unknown as Op);
  }
  private patch(id: string, path: string, value: unknown, role?: Role): void {
    this.write({ op: "patch", id, path, value }, role);
  }

  /** SetSelectedItemNumber — the one op a scrubber sends. */
  setSelectedItemNumber(browserId: string, itemNumber: number, role: Role = "human"): void {
    const b = this.browser(browserId);
    if (!b || (b.selectedItemNumber ?? -1) === itemNumber) return;
    this.patch(browserId, "#/selectedItemNumber", itemNumber, role);
  }
  /** SetSelectedItemByIndexValue. False when the master has no such item. */
  setSelectedItemByIndexValue(browserId: string, indexValue: string, exactMatchRequired = true, role: Role = "human"): boolean {
    const m = this.masterSequence(browserId);
    if (!m) return false;
    const i = itemNumberFromIndexValue(m.items ?? [], indexValue, m, exactMatchRequired);
    if (i < 0) return false;
    this.setSelectedItemNumber(browserId, i, role);
    return true;
  }
  /** SelectNextItem. Returns the new item number (-1 for an empty browser). */
  selectNextItem(browserId: string, selectionIncrement = 1, role: Role = "human"): number {
    const b = this.browser(browserId);
    if (!b) return -1;
    const next = nextItemNumber(
      b.selectedItemNumber ?? -1, this.numberOfItems(browserId), selectionIncrement,
      b.playbackLooped ?? BROWSER_DEFAULTS.playbackLooped,
    );
    if (next.selectedItemNumber < 0) return -1;
    if (next.stopPlayback && b.playbackActive) this.patch(browserId, "#/playbackActive", false, role);
    this.setSelectedItemNumber(browserId, next.selectedItemNumber, role);
    return next.selectedItemNumber;
  }
  /** SelectFirstItem. */
  selectFirstItem(browserId: string, role: Role = "human"): number {
    const i = this.numberOfItems(browserId) > 0 ? 0 : -1;
    this.setSelectedItemNumber(browserId, i, role);
    return i;
  }
  /** SelectLastItem. */
  selectLastItem(browserId: string, role: Role = "human"): number {
    const i = this.numberOfItems(browserId) - 1;
    this.setSelectedItemNumber(browserId, i, role);
    return i;
  }
  /** SetPlaybackActive. The place that calls this is the one that advances the browser. */
  setPlaybackActive(browserId: string, active: boolean, role: Role = "human"): void {
    const b = this.browser(browserId);
    if (!b || (b.playbackActive ?? false) === active) return;
    this.patch(browserId, "#/playbackActive", active, role);
  }

  /** AddSynchronizedNode: put a sequence under a browser, optionally with an existing proxy.
   *  Stops playback and recording, as Slicer does. Throws when the sequence cannot be browsed
   *  with the master (index name, unit or type differ). */
  addSynchronizedSequenceNode(
    browserId: string,
    sequenceId: string,
    proxyId?: string,
    properties: Omit<SynchronizedSequence, "sequence" | "proxy"> = {},
    role: Role = "human",
  ): void {
    const b = this.browser(browserId);
    const s = this.sequence(sequenceId);
    if (!b || !s) throw new Error(`addSynchronizedSequenceNode: no browser ${browserId} or sequence ${sequenceId}`);
    const list = b.sequences ?? [];
    if (list.some((e) => e.sequence === sequenceId)) return;
    const master = this.masterSequence(browserId);
    if (master && !isCompatibleForBrowsing(master, s)) {
      throw new Error(
        `sequence ${sequenceId} is not compatible for browsing with ${master.id}: index name, unit and type must match`,
      );
    }
    if (b.playbackActive) this.patch(browserId, "#/playbackActive", false, role);
    if (b.recordingActive) this.patch(browserId, "#/recordingActive", false, role);
    const entry: SynchronizedSequence = { sequence: sequenceId, ...SYNCHRONIZATION_DEFAULTS, ...properties };
    if (proxyId) entry.proxy = proxyId;
    this.patch(browserId, "#/sequences", [...list, entry], role);
    if ((b.selectedItemNumber ?? -1) < 0 && this.numberOfItems(browserId) > 0) this.setSelectedItemNumber(browserId, 0, role);
  }

  /** SetDataNodeAtValue on a sequence in the scene. */
  setDataNodeAtValue(sequenceId: string, node: DataNode, indexValue: string, role: Role = "human"): void {
    const s = this.sequence(sequenceId);
    if (!s) throw new Error(`setDataNodeAtValue: no sequence ${sequenceId}`);
    const data: DataNode = { type: node.type, ...structuredClone(Object.fromEntries(nodeContent(node))) };
    const items = s.items ?? [];
    const at = itemNumberFromIndexValue(items, indexValue, s, true);
    if (at >= 0) this.patch(sequenceId, `#/items/${at}/node`, data, role);
    else this.patch(sequenceId, "#/items", withDataNodeAtValue(items, { index: indexValue, node: data }, s), role);
  }

  // ── the feed ──────────────────────────────────────────────────────────────

  private derives(c: Change): boolean {
    return this.authority === "all" || c.origin === this.scene.origin;
  }

  private onChange(c: Change): void {
    if (c.kind === "reset") { this.playing.clear(); this.clocks.clear(); this.lastSelected.clear(); return; }
    if (c.kind === "remove") { this.playing.delete(c.id); this.clocks.delete(c.id); this.lastSelected.delete(c.id); return; }
    const node = c.node;
    if (!node) return;
    if (isBrowser(node)) {
      const selected = node.selectedItemNumber ?? -1;
      const moved = this.lastSelected.get(node.id) !== selected;
      this.lastSelected.set(node.id, selected);
      if (!node.playbackActive) { this.playing.delete(node.id); this.clocks.delete(node.id); }
      else if (this.derives(c)) this.playing.add(node.id);
      // One driver per browser: a selection that arrives from a peer while this place is playing
      // means the peer is advancing it too (a connected 3D Slicer plays whenever PlaybackActive
      // is set), so this place stops driving and follows.
      else if (moved && this.authority !== "all") { this.playing.delete(node.id); this.clocks.delete(node.id); }
      if (this.derives(c)) this.updateProxyNodesFromSequences(node.id);
      return;
    }
    if (!this.derives(c)) return;
    if (isSequence(node)) {
      for (const b of this.browsers()) {
        if (b.sequences?.some((e) => e.sequence === node.id)) this.updateProxyNodesFromSequences(b.id);
      }
      return;
    }
    for (const b of this.browsers()) {
      if (b.sequences?.some((e) => e.proxy === node.id)) this.updateSequencesFromProxyNodes(b.id, node.id);
    }
  }

  // ── sequence → proxy ──────────────────────────────────────────────────────

  /** UpdateProxyNodesFromSequences: make every proxy of `browserId` show the data node at the
   *  selected item. Writes only the fields that differ, so a browser change that leaves a proxy
   *  as it is writes nothing. */
  updateProxyNodesFromSequences(browserId: string): void {
    if (this.updating.has(browserId)) return;
    const b = this.browser(browserId);
    if (!b || b.recordingActive) return;
    const master = this.masterSequence(browserId);
    if (!master) return;
    this.updating.add(browserId);
    try {
      const selected = b.selectedItemNumber ?? -1;
      const masterItems = master.items ?? [];
      const indexValue = selected >= 0 && selected < masterItems.length ? masterItems[selected].index : "0";
      const list = b.sequences ?? [];
      for (let k = 0; k < list.length; k++) {
        const sync = list[k];
        const seq = this.sequence(sync.sequence);
        if (!seq || !(sync.playback ?? SYNCHRONIZATION_DEFAULTS.playback)) continue;
        let proxy = sync.proxy ? this.scene.nodes.get(sync.proxy) : undefined;
        const decision = resolveSourceDataNode(
          seq, sync, indexValue, selected, proxy as Record<string, unknown> | undefined, this.defaults,
        );
        if (decision.insert) {
          this.patch(seq.id, "#/items", withDataNodeAtValue(seq.items ?? [], decision.insert, seq));
        }
        if (!decision.source) {
          // Slicer hides the proxy only when the proxy is itself a display node.
          if (decision.hide && proxy && proxy.type.endsWith("Display") && proxy.visible !== false) {
            this.patch(proxy.id, "#/visible", false);
          }
          continue;
        }
        if (proxy && proxy.type !== decision.source.type) proxy = undefined;   // wrong class: not reusable
        if (!proxy) {
          // AddProxyNode: the first use of a sequence creates the node that will show it.
          const id = this.unusedId(`${seq.id}.proxy`);
          this.write({ op: "put", id, node: { ...structuredClone(decision.source), id, name: seq.name ?? id } });
          this.patch(browserId, `#/sequences/${k}/proxy`, id);
          proxy = this.scene.nodes.get(id);
          if (!proxy) continue;
        }
        for (const [key, value] of contentPatches(proxy as Record<string, unknown>, decision.source)) {
          this.patch(proxy.id, `#/${key}`, structuredClone(value));
        }
        if (sync.overwriteProxyName) {
          const name = proxyNodeName(seq, indexValue, selected, b.indexDisplayMode ?? BROWSER_DEFAULTS.indexDisplayMode);
          if (proxy.name !== name) this.patch(proxy.id, "#/name", name);
        }
      }
    } finally {
      this.updating.delete(browserId);
    }
  }

  private unusedId(base: string): string {
    if (!this.scene.nodes.has(base)) return base;
    let i = 1;
    while (this.scene.nodes.has(`${base}${i}`)) i++;
    return `${base}${i}`;
  }

  // ── proxy → sequence ──────────────────────────────────────────────────────

  /** UpdateSequencesFromProxyNodes: a proxy was edited. With saveChanges on, the edit is stored
   *  in the selected item; in setToDefault mode an edit at a time point the sequence does not
   *  have is reverted instead. Ignored during playback. */
  updateSequencesFromProxyNodes(browserId: string, proxyId: string): void {
    if (this.updating.has(browserId)) return;
    const b = this.browser(browserId);
    const master = this.masterSequence(browserId);
    const proxy = this.scene.nodes.get(proxyId);
    if (!b || !master || !proxy || b.playbackActive || b.recordingActive) return;
    const sync = b.sequences?.find((e) => e.proxy === proxyId);
    const seq = this.sequence(sync?.sequence);
    const selected = b.selectedItemNumber ?? -1;
    if (!sync || !seq || !sync.saveChanges || selected < 0) return;
    const indexValue = master.items?.[selected]?.index;
    if (indexValue === undefined) return;
    this.updating.add(browserId);
    try {
      const mayBeMissing = (sync.missingItemMode ?? SYNCHRONIZATION_DEFAULTS.missingItemMode) === "setToDefault";
      const items = seq.items ?? [];
      // Slicer finds the closest item, then updates the item at the EXACT index value
      // (UpdateDataNodeAtValue), so a proxy shown from an earlier item is not written back.
      const closest = itemNumberFromIndexValue(items, indexValue, seq, mayBeMissing);
      if (closest >= 0) {
        const exact = itemNumberFromIndexValue(items, indexValue, seq, true);
        if (exact < 0) return;
        const stored = items[exact].node as Record<string, unknown>;
        for (const [key, value] of contentPatches(stored, proxy as Record<string, unknown>)) {
          this.patch(seq.id, `#/items/${exact}/node/${key}`, structuredClone(value));
        }
      } else if (mayBeMissing) {
        const fresh = { type: proxy.type, ...(this.defaults[proxy.type] ?? {}) };
        for (const [key, value] of contentPatches(proxy as Record<string, unknown>, fresh)) {
          this.patch(proxy.id, `#/${key}`, structuredClone(value));
        }
      }
    } finally {
      this.updating.delete(browserId);
    }
  }

  // ── playback ──────────────────────────────────────────────────────────────

  /** UpdateAllProxyNodes: advance every browser this place is playing. Call it from the frame
   *  loop (or a timer) with a monotonic clock in seconds. Returns true when any browser moved. */
  tick(nowSec: number): boolean {
    let moved = false;
    for (const b of this.browsers()) {
      if (!this.isDriving(b.id)) { this.clocks.delete(b.id); continue; }
      const clock = this.clocks.get(b.id);
      if (!clock) { this.clocks.set(b.id, { last: nowSec, phase: 0 }); continue; }   // just started
      const increment = playbackIncrement(clock, nowSec - clock.last, b.playbackRateFps ?? BROWSER_DEFAULTS.playbackRateFps);
      clock.last = nowSec;
      if (increment <= 0) continue;
      const skip = b.playbackItemSkippingEnabled ?? BROWSER_DEFAULTS.playbackItemSkippingEnabled;
      // Without skipping, one item is shown per tick and the rest stay due (Slicer advances its
      // reference time by the items consumed), so every item is displayed.
      if (!skip) clock.phase += increment - 1;
      this.selectNextItem(b.id, skip ? increment : 1, this.role);
      moved = true;
    }
    return moved;
  }
}
