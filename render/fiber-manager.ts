// FiberDisplayableManager — mirrors SlicerDMRI's vtkMRMLFiberBundle displayable manager for mrson
// `mesh` nodes that carry polylines (`lines` + `lineOffsets`, see mrson/schema/mrson-core.schema.json).
// Every such bundle becomes a set of strands in ONE FiberField (capsule tubes inside the ray-march,
// render/fiber-field.ts), each bundle owning one palette slot, so a colour / opacity / visibility change
// — on the bundle's modelDisplay or on a folder above it — is a palette write and never a rebuild.
//
// Geometry arrives as content-addressed blobs: float32 xyz `points` in RAS world, and the VTK cell-array
// pair uint32 `lineOffsets` / uint32 `lines`. The FiberField bakes its capsule grid at construction, so
// the set of bundles present (and a capsule budget) decides when it is rebuilt; bundles arriving in a
// burst (an atlas import streams 150 of them) are coalesced into one build.
//
// BUDGET. A whole-atlas tract set is tens of millions of capsules; the field can hold a couple of
// million before frame time and GPU memory give out. Over budget, every bundle keeps the same
// FRACTION of its streamlines, chosen by a low-discrepancy sequence over the line index so the kept set
// is a uniform sample of each bundle and grows monotonically when the budget is raised.

import type { DisplayableManager, LiveScene } from "./livescene.ts";
import type { MrsonNode } from "./mrson.ts";
import { FiberField, type RGBA, type Strand } from "./fiber-field.ts";
import { getBlobFetch } from "./zarr.ts";
import { effectiveVisible } from "../logic/hierarchy.ts";

interface Geom { key: string; points: Float32Array; offsets: Uint32Array; conn: Uint32Array }

export interface FiberManagerOpts {
  /** Capsules (polyline edges) the field may hold; default 1.5M. */
  maxCapsules?: number;
  /** Tube radius (mm) for a bundle whose visible display is a LINE display (Slicer draws 1-px lines; a
   *  tube has to have some width). A visible TUBE display's own tubeRadius wins. Default 0.2. */
  lineRadiusMm?: number;
}

const GOLDEN = 0.6180339887498949;
const PAL_MAX = 255;   // FiberField palette ids are 1..255

export class FiberDisplayableManager implements DisplayableManager {
  interestedTypes = ["mesh", "modelDisplay", "folder"];
  private meshes = new Map<string, MrsonNode>();
  private displays = new Map<string, MrsonNode>();
  private geom = new Map<string, Geom>();
  private loading = new Set<string>();
  private blobBaseHref = "";
  private field?: FiberField;
  private built = "";                 // signature of what the current field was built from
  private slots = new Map<string, number>();   // mesh id -> palette id
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scene?: LiveScene;
  /** Numbers for the status line / tests. */
  stats = { bundles: 0, strands: 0, capsules: 0, fraction: 1 };

  constructor(private dev: GPUDevice, private opts: FiberManagerOpts = {}) {}

  onNodeAdded(node: MrsonNode, scene: LiveScene): void {
    this.scene = scene;
    this.blobBaseHref = scene.blobBase();
    if (node.type === "mesh") {
      if (node.lines && node.lineOffsets && node.points) { this.meshes.set(node.id, node); void this.ensureGeom(node); }
      else if (this.meshes.delete(node.id)) this.geom.delete(node.id);
    } else if (node.type === "modelDisplay") this.displays.set(node.id, node);
    // a folder change (visibility) only needs a palette pass
    this.schedule();
  }
  onNodeRemoved(id: string): void {
    this.meshes.delete(id); this.displays.delete(id); this.geom.delete(id);
    this.schedule();
  }
  onSceneClosed(scene: LiveScene): void {
    this.meshes.clear(); this.displays.clear(); this.geom.clear(); this.slots.clear();
    this.field = undefined; this.built = "";
    scene.view?.removeField("fibers");
  }

  /** The display node that decides how this bundle looks: the first VISIBLE one (SlicerDMRI keeps a
   *  line, a tube and a glyph display per bundle; usually only the line display is on). */
  private displayFor(mesh: MrsonNode): MrsonNode | undefined {
    const ids = ((mesh.refs as Record<string, string[]> | undefined)?.display) ?? [];
    let first: MrsonNode | undefined;
    for (const id of ids) {
      const d = this.displays.get(id);
      if (!d) continue;
      first ??= d;
      if (d.visible !== false) return d;
    }
    return first;
  }

  private async ensureGeom(mesh: MrsonNode): Promise<void> {
    const key = `${mesh.points}|${mesh.lines}|${mesh.lineOffsets}`;
    if (this.geom.get(mesh.id)?.key === key || this.loading.has(mesh.id)) return;
    this.loading.add(mesh.id);
    try {
      const get = (h: string) => getBlobFetch()(new URL(h, this.blobBaseHref).href).then((r) => { if (!r.ok) throw new Error(`${r.status} fetching ${h}`); return r.arrayBuffer(); });
      const [p, l, o] = await Promise.all([get(mesh.points as string), get(mesh.lines as string), get(mesh.lineOffsets as string)]);
      this.geom.set(mesh.id, { key, points: new Float32Array(p), conn: new Uint32Array(l), offsets: new Uint32Array(o) });
    } catch (e) {
      console.warn("[fibers]", mesh.id, (e as Error).message);
    } finally { this.loading.delete(mesh.id); }
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.refresh(); }, 60);
  }

  /** Colour + opacity of a bundle's palette slot: display colour, display opacity, and alpha 0 when the
   *  bundle, its display or any folder above it is hidden. */
  private rgbaFor(mesh: MrsonNode): RGBA {
    const d = this.displayFor(mesh);
    const col = (d?.color as number[]) ?? [0.8, 0.8, 0.8, 1];
    const shown = this.scene ? effectiveVisible(mesh, this.scene.nodes, d ? d.visible !== false : true) : d?.visible !== false;
    const alpha = shown ? ((d?.opacity as number) ?? 1) : 0;
    return [col[0], col[1], col[2], alpha];
  }

  private refresh(): void {
    const view = this.scene?.view;
    if (!view) return;
    // bundles with geometry in hand, in a stable order (insertion)
    const ready = [...this.meshes.values()].filter((m) => this.geom.get(m.id)?.key === `${m.points}|${m.lines}|${m.lineOffsets}`);
    if (!ready.length) {
      if (this.field) { this.field = undefined; this.built = ""; view.removeField("fibers"); }
      this.stats = { bundles: 0, strands: 0, capsules: 0, fraction: 1 };
      return;
    }
    // palette slots: keep existing assignments, hand out new ones
    for (const m of ready) if (!this.slots.has(m.id)) this.slots.set(m.id, this.nextSlot());
    const sig = ready.map((m) => `${m.id}:${this.geom.get(m.id)!.key}:${this.slots.get(m.id)}`).join("\n") + `\n${this.radiusFor(ready)}`;
    if (sig !== this.built || !this.field) {
      this.build(ready, view);
      this.built = sig;
    } else {
      for (const m of ready) this.field.setBundleColor(this.slots.get(m.id)!, this.rgbaFor(m));
      view.redraw();
    }
  }

  private nextSlot(): number {
    const used = new Set(this.slots.values());
    for (let i = 1; i <= PAL_MAX; i++) if (!used.has(i)) return i;
    return PAL_MAX;   // more than 255 bundles share the last slot (and its colour)
  }

  /** One radius for the field: a visible tube display's radius, else the line-display default. */
  private radiusFor(ready: MrsonNode[]): number {
    const radii: number[] = [];
    for (const m of ready) {
      const d = this.displayFor(m);
      if (d && d.visible !== false && typeof d.tubeRadius === "number" && d.representation === "surface") radii.push(d.tubeRadius as number);
    }
    if (!radii.length) return this.opts.lineRadiusMm ?? 0.2;
    radii.sort((a, b) => a - b);
    return radii[radii.length >> 1];
  }

  private build(ready: MrsonNode[], view: NonNullable<LiveScene["view"]>): void {
    const budget = this.opts.maxCapsules ?? 1_500_000;
    let total = 0;
    for (const m of ready) { const g = this.geom.get(m.id)!; total += Math.max(0, g.conn.length - (g.offsets.length - 1)); }
    const fraction = total > budget ? budget / total : 1;
    const strands: Strand[] = [];
    const colors: Record<number, RGBA> = {};
    let capsules = 0;
    for (const m of ready) {
      const g = this.geom.get(m.id)!, slot = this.slots.get(m.id)!;
      colors[slot] = this.rgbaFor(m);
      const n = g.offsets.length - 1;
      for (let i = 0; i < n; i++) {
        if (fraction < 1 && ((i * GOLDEN) % 1) >= fraction) continue;   // low-discrepancy uniform sample
        const a = g.offsets[i], b = g.offsets[i + 1];
        if (b - a < 2) continue;
        const pts = new Float32Array((b - a) * 3);
        for (let k = a, j = 0; k < b; k++, j += 3) { const p = g.conn[k] * 3; pts[j] = g.points[p]; pts[j + 1] = g.points[p + 1]; pts[j + 2] = g.points[p + 2]; }
        strands.push({ points: pts, bundle: slot });
        capsules += b - a - 1;
      }
    }
    this.field = new FiberField(this.dev, strands, {
      radius: this.radiusFor(ready), bundleColors: colors,
      // the tracts demo's tuned look (render/demos/tracts-scene.ts): brighter shading than the field's
      // default because a mass of sub-pixel tubes is lit at grazing angles, object-space occlusion for the
      // regional sense of depth, light halos so neighbouring strands separate instead of matting.
      shade: [0.45, 1.10, 0.30, 48], aoStrength: 0.7, aoRadiusMm: 2, aoDensityScale: 0.012, haloStrength: 0.4, haloWidthMm: 0.5,
    });
    this.stats = { bundles: ready.length, strands: strands.length, capsules, fraction };
    view.setField("fibers", this.field);
  }
}
