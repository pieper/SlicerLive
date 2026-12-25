// Local volume ingest (W1): turn a Volume (typed array + geometry) into ordinary LiveScene nodes — an `image`
// node whose voxels are content-addressed zarr chunks (the SAME layout Slicer's serializer writes:
// chunks (64,128,128) of the C-order (nz,ny,nx) array, zlib-deflated, named "sha256-<hex>" of the compressed
// bytes), a `scalarVolumeDisplay`, and the slice composites pointing at it. Chunks are served to the
// existing DisplayableManagers through the pluggable blob fetch (render/zarr.ts setBlobFetch), so a file
// dropped on the page renders through exactly the same code path as a volume streamed from Slicer, and a
// session can cache the chunks like any other blob. Pure TS (no DOM); the panel is render/demos/load-panel.ts.
import type { ZarrDesc } from "../render/zarr.ts";
import { getBlobFetch, setBlobFetch } from "../render/zarr.ts";
import type { Volume } from "./readers/nifti.ts";
import { deflateBytes, sha256Name } from "./bytes.ts";
import type { LiveScene } from "../render/livescene.ts";
import type { MrsonNode } from "../render/mrson.ts";
import { histogramPercentiles } from "./window-level.ts";

export const CHUNK_MAX: [number, number, number] = [64, 128, 128];   // (cz, cy, cx) — Slicer's _write_zarr rule

export interface ZarrBlobs { desc: ZarrDesc; blobs: Map<string, Uint8Array> }

// Moved to logic/bytes.ts, so the MRCOM writer and this path cannot drift on what a chunk IS
// ("zlib-wrapped deflate, named by the sha256 of the compressed bytes" is a format commitment).
// `sha256` keeps its old name and its "sha256-"-prefixed return value for back-compat.
export { deflateBytes as deflate, sha256Name as sha256 } from "./bytes.ts";

/** The chunk grid a volume of these dims gets. Exported so a caller can say which chunks it dirtied. */
export function zarrGrid(dims: [number, number, number]): { chunks: [number, number, number]; grid: [number, number, number] } {
  const [nx, ny, nz] = dims;
  const chunks: [number, number, number] = [Math.min(CHUNK_MAX[0], nz), Math.min(CHUNK_MAX[1], ny), Math.min(CHUNK_MAX[2], nx)];
  return { chunks, grid: [Math.ceil(nz / chunks[0]), Math.ceil(ny / chunks[1]), Math.ceil(nx / chunks[2])] };
}

/** The chunk keys an IJK box touches — what a brush stroke actually changed. */
export function chunksForBox(
  dims: [number, number, number],
  lo: [number, number, number],
  hi: [number, number, number],
): string[] {
  const { chunks, grid } = zarrGrid(dims);
  const [cz, cy, cx] = chunks;
  const clamp = (v: number, n: number) => Math.max(0, Math.min(n - 1, v));
  const keys: string[] = [];
  for (let kk = clamp(Math.floor(lo[2] / cz), grid[0]); kk <= clamp(Math.floor(hi[2] / cz), grid[0]); kk++) {
    for (let jj = clamp(Math.floor(lo[1] / cy), grid[1]); jj <= clamp(Math.floor(hi[1] / cy), grid[1]); jj++) {
      for (let ii = clamp(Math.floor(lo[0] / cx), grid[2]); ii <= clamp(Math.floor(hi[0] / cx), grid[2]); ii++) {
        keys.push(`${kk}.${jj}.${ii}`);
      }
    }
  }
  return keys;
}

/**
 * Chunk + compress + hash a volume's voxels. `data` is C-order (z,y,x) with dims [nx,ny,nz].
 *
 * `only` re-encodes just those chunk keys and reuses `previous`'s hashes for the rest. A brush
 * stroke touches one or two chunks out of a few, so a full re-encode after every stroke is a
 * stall the user feels - 311 ms on a 512x512x400 labelmap, against a few ms for the chunks that
 * actually changed.
 */
export async function volumeToZarr(
  data: Volume["data"],
  dims: [number, number, number],
  dtype: string,
  only?: { keys: Iterable<string>; previous: ZarrDesc },
): Promise<ZarrBlobs> {
  const [nx, ny, nz] = dims;
  const shape: [number, number, number] = [nz, ny, nx];
  const chunks: [number, number, number] = [Math.min(CHUNK_MAX[0], nz), Math.min(CHUNK_MAX[1], ny), Math.min(CHUNK_MAX[2], nx)];
  const grid: [number, number, number] = [Math.ceil(nz / chunks[0]), Math.ceil(ny / chunks[1]), Math.ceil(nx / chunks[2])];
  const [cz, cy, cx] = chunks;
  const Ctor = data.constructor as new (n: number) => Volume["data"];
  const bpe = (data as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
  const blobs = new Map<string, Uint8Array>();
  const chunkHashes: Record<string, string> = {};
  let bytes = 0;
  // An incremental commit keeps the hashes of the chunks it is not touching; the blobs for those
  // are already in whatever store served them, so they are not re-emitted.
  const wanted = only ? new Set(only.keys) : null;
  if (only) {
    Object.assign(chunkHashes, only.previous.chunkHashes);
    bytes = only.previous.bytes ?? 0;
  }
  for (let kk = 0; kk < grid[0]; kk++) for (let jj = 0; jj < grid[1]; jj++) for (let ii = 0; ii < grid[2]; ii++) {
    if (wanted && !wanted.has(`${kk}.${jj}.${ii}`)) continue;
    const sub = new Ctor(cz * cy * cx);                                          // zero-padded full chunk
    const z0 = kk * cz, y0 = jj * cy, x0 = ii * cx;
    const zw = Math.min(cz, nz - z0), yw = Math.min(cy, ny - y0), xw = Math.min(cx, nx - x0);
    for (let z = 0; z < zw; z++) for (let y = 0; y < yw; y++) {
      const src = ((z0 + z) * ny + (y0 + y)) * nx + x0, dst = (z * cy + y) * cx;
      (sub as unknown as { set(a: ArrayLike<number>, o: number): void }).set((data as unknown as { subarray(a: number, b: number): ArrayLike<number> }).subarray(src, src + xw), dst);
    }
    const raw = new Uint8Array(sub.buffer, sub.byteOffset, sub.length * bpe);
    const comp = await deflateBytes(raw);
    const h = await sha256Name(comp);
    if (!blobs.has(h)) { blobs.set(h, comp); bytes += comp.byteLength; }
    chunkHashes[`${kk}.${jj}.${ii}`] = h;
  }
  return { desc: { shape, chunks, chunkGrid: grid, dtype, bytes, chunkHashes }, blobs };
}

/** Serves locally produced blobs to the DisplayableManagers (chained in front of whatever fetch was installed). */
export class LocalBlobStore {
  private blobs = new Map<string, Uint8Array>();
  private installed = false;
  private onStore?: (hash: string, bytes: Uint8Array) => void;
  constructor(opts: { onStore?: (hash: string, bytes: Uint8Array) => void } = {}) { this.onStore = opts.onStore; }
  add(blobs: Map<string, Uint8Array>): void {
    for (const [h, b] of blobs) { if (!this.blobs.has(h)) { this.blobs.set(h, b); this.onStore?.(h, b); } }
    this.install();
  }
  /** Forget blobs nothing refers to any more (the chunks of a volume whose node was removed). */
  remove(hashes: Iterable<string>): void { for (const h of hashes) this.blobs.delete(h); }
  has(hash: string): boolean { return this.blobs.has(hash); }
  get(hash: string): Uint8Array | undefined { return this.blobs.get(hash); }
  size(): number { return this.blobs.size; }
  private install(): void {
    if (this.installed) return;
    this.installed = true;
    const prev = getBlobFetch();
    setBlobFetch((url) => {
      const h = url.slice(url.lastIndexOf("/") + 1);
      const b = this.blobs.get(h);
      return b ? Promise.resolve(new Response(b as BlobPart, { status: 200 })) : prev(url);
    });
  }
}

let seq = 0;
export const nextLocalId = (kind: string) => `local-${kind}-${++seq}-${Date.now().toString(36)}`;

/** Slicer's default W/L for a new volume is the 0.1..99.9 percentile range (vtkMRMLScalarVolumeDisplayNode::CalculateAutoLevels);
 *  W3 lands the exact histogram; this is the same idea on a subsample so W1 shows something sensible. */
export function percentileWindowLevel(data: Volume["data"], lo = 0.001, hi = 0.999): { window: number; level: number; range: [number, number] } {
  // W3: the exact vtkImageHistogramStatistics-style histogram (logic/window-level.ts), not the old subsample sort.
  const [a, b] = histogramPercentiles(data as Parameters<typeof histogramPercentiles>[0], lo, hi);
  let mn = Infinity, mx = -Infinity;
  const n = data.length, step = Math.max(1, Math.floor(n / 500000));
  for (let i = 0; i < n; i += step) { const v = data[i] as number; if (v < mn) mn = v; if (v > mx) mx = v; }
  return { window: Math.max(1e-6, b - a), level: (a + b) / 2, range: [mn, mx] };
}

export interface LoadedVolume { imageId: string; displayId: string; nodes: MrsonNode[] }

/** Build the mrson nodes for a local volume (no scene side effects; testable). */
export async function volumeNodes(vol: Volume, opts: { name?: string; labelmap?: boolean } = {}): Promise<{ nodes: MrsonNode[]; blobs: Map<string, Uint8Array>; imageId: string; displayId: string }> {
  const { desc, blobs } = await volumeToZarr(vol.data, vol.dims, vol.dtype);
  const imageId = nextLocalId("image"), displayId = nextLocalId("display");
  const wl = percentileWindowLevel(vol.data);
  const name = opts.name ?? vol.name ?? "Volume";
  const image: MrsonNode = {
    type: "image", id: imageId, name, frame: "RAS", dims: vol.dims, comps: 1, ijkToRAS: vol.ijkToRAS, zarr: desc,
    labelmap: !!opts.labelmap, refs: { display: [displayId] }, source: { mrmlClass: opts.labelmap ? "vtkMRMLLabelMapVolumeNode" : "vtkMRMLScalarVolumeNode" },
    origin: { local: true, dtype: vol.dtype, ...(vol.meta ?? {}) },
  };
  const display: MrsonNode = opts.labelmap
    ? { type: "labelMapDisplay", id: displayId, name: `${name} display`, frame: "RAS", visible: true, interpolate: false, refs: {}, source: { mrmlClass: "vtkMRMLLabelMapVolumeDisplayNode" }, origin: { local: true } }
    : { type: "scalarVolumeDisplay", id: displayId, name: `${name} display`, frame: "RAS", visible: true, window: wl.window, level: wl.level, autoWindowLevel: true,
        interpolate: true, applyThreshold: false, threshold: [wl.range[0], wl.range[1]], color: [1, 1, 1, 1], refs: {}, source: { mrmlClass: "vtkMRMLScalarVolumeDisplayNode" }, origin: { local: true } };
  return { nodes: [display, image], blobs, imageId, displayId };
}

/** Make an image a layer of every slice composite, creating the Red/Yellow/Green composites for a
 *  standalone scene that has none. The half of loadVolumeIntoScene that is not about the voxels, for a
 *  caller that builds its nodes with volumeNodes() and writes them itself. */
export function showInSliceComposites(live: LiveScene, imageId: string, layer: "background" | "foreground" | "label" = "background"): void {
  const composites = [...live.nodes.values()].filter((n) => n.type === "sliceComposite");
  if (composites.length === 0) {
    for (const ln of ["Red", "Yellow", "Green"]) {
      const id = `local-sliceComposite-${ln}`;
      live.write({ op: "put", id, node: { type: "sliceComposite", id, name: `${ln} composite`, layoutName: ln, refs: { [layer]: [imageId] }, foregroundOpacity: 0, labelOpacity: 1, compositing: 0, linkedControl: false, hotLinkedControl: false, source: { mrmlClass: "vtkMRMLSliceCompositeNode" }, origin: { local: true } } });
    }
  } else {
    for (const c of composites) live.write({ op: "patch", id: c.id, path: `#/refs/${layer}`, value: [imageId] });
  }
}

/** Put the volume into the LiveScene as background of every slice composite (creating Red/Yellow/Green composites
 *  for a standalone scene that has none), so it shows exactly the way a Slicer-loaded volume would. */
export async function loadVolumeIntoScene(live: LiveScene, store: LocalBlobStore, vol: Volume, opts: { name?: string; labelmap?: boolean; layer?: "background" | "foreground" | "label" } = {}): Promise<LoadedVolume> {
  const built = await volumeNodes(vol, opts);
  store.add(built.blobs);
  for (const n of built.nodes) live.write({ op: "put", id: n.id, node: n });
  showInSliceComposites(live, built.imageId, opts.layer ?? (opts.labelmap ? "label" : "background"));
  return { imageId: built.imageId, displayId: built.displayId, nodes: built.nodes };
}
