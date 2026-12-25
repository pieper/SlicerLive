// Where every block of the architecture model sits in space. Pure and deterministic: the same
// model always gives the same layout, so a block keeps its place between runs and between the
// side-by-side panes that compare two apps.
//
// One plate per layer, stacked along S (up), lowest layer at the bottom. Height means layer and
// nothing else: no quantity is encoded in depth. On a plate, blocks are a treemap grouped by
// folder, with one area scale for the whole stack, so a small layer reads as a small island on
// its plate (LiveScene is the narrow waist) and a large one fills it.
import type { Model } from "./extract.ts";

export type Vec3 = [number, number, number];
export type TileKind = "module" | "sl" | "nodeType" | "manager";
export interface Tile {
  id: string; kind: TileKind; layer: string; group: string; label: string;
  min: Vec3; max: Vec3;
  /** Source to show for this tile. */
  file?: string; line?: number;
}
export interface Plate { layer: string; name: string; index: number; z: number; min: Vec3; max: Vec3 }
export interface GroupBox { layer: string; name: string; min: Vec3; max: Vec3 }
export interface Layout { tiles: Tile[]; plates: Plate[]; groups: GroupBox[]; center: Vec3; radius: number; byId: Map<string, Tile> }

export const PLATE_W = 1400, PLATE_D = 820, GAP = 330, TILE_H = 14;

interface Weighted { id: string; w: number }
export interface Rect { x: number; y: number; w: number; h: number }

/** Squarified treemap (Bruls et al.): fills `r` with one rectangle per item, areas in
 *  proportion to weight. Items are taken largest first, ties by id. */
export function treemap<T extends Weighted>(items: T[], r: Rect): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const sorted = [...items].sort((a, b) => b.w - a.w || (a.id < b.id ? -1 : 1));
  const total = sorted.reduce((s, i) => s + i.w, 0);
  if (!total || r.w <= 0 || r.h <= 0) return out;
  const k = (r.w * r.h) / total;
  let { x, y, w, h } = r, i = 0;
  const worst = (row: number[], side: number) => {
    const s = row.reduce((a, b) => a + b, 0);
    return Math.max((side * side * Math.max(...row)) / (s * s), (s * s) / (side * side * Math.min(...row)));
  };
  while (i < sorted.length) {
    const side = Math.min(w, h);
    const row: number[] = [sorted[i].w * k];
    let j = i + 1;
    while (j < sorted.length && worst([...row, sorted[j].w * k], side) <= worst(row, side)) row.push(sorted[j++].w * k);
    const s = row.reduce((a, b) => a + b, 0), thick = s / side;
    let o = 0;
    row.forEach((a, n) => {
      const len = a / thick;
      out.set(sorted[i + n].id, w >= h ? { x, y: y + o, w: thick, h: len } : { x: x + o, y, w: len, h: thick });
      o += len;
    });
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    i = j;
  }
  return out;
}

const folderOf = (id: string) => {
  const p = id.split("/"); p.pop();
  return p.slice(0, 2).join("/") || ".";
};
const base = (id: string) => id.split("/").pop()!.replace(/\.(ts|html)$/, "");

export interface Item { id: string; kind: TileKind; layer: string; group: string; label: string; w: number; file?: string; line?: number }

/** Every block of the model with its layer, its group on the plate and its weight. */
export function items(model: Model): Item[] {
  const raw: Item[] = [];
  for (const m of model.modules) {
    raw.push({ id: m.id, kind: "module", layer: m.layer, group: m.external ? m.id.split(":")[0] : folderOf(m.id), label: base(m.id),
      w: Math.min(40, Math.max(7, Math.sqrt(m.lines))), file: m.id, line: 1 });
    for (const g of m.managers ?? []) {
      raw.push({ id: `manager:${g.name}`, kind: "manager", layer: "core", group: "displayable managers", label: g.name.replace(/DisplayableManager$/, ""), w: 11, file: m.id, line: g.line });
    }
  }
  for (const t of model.nodeTypes) raw.push({ id: `type:${t.name}`, kind: "nodeType", layer: "mrson", group: "node types", label: t.name, w: 8, file: "mrson/schema/mrson-core.schema.json" });
  for (const s of model.sl) {
    const parts = s.path.split(".");
    raw.push({ id: `sl:${s.path}`, kind: "sl", layer: "api", group: parts.length > 2 ? parts.slice(0, -1).join(".") : "sl", label: parts[parts.length - 1], w: 7, file: "api/sl.d.ts", line: s.line });
  }

  return raw;
}

export function layout(model: Model): Layout {
  const raw = items(model);
  const perLayer = model.layers.map((l) => raw.filter((r) => r.layer === l.id));
  const maxW = Math.max(...perLayer.map((rs) => rs.reduce((s, r) => s + r.w, 0)));
  const tiles: Tile[] = [], plates: Plate[] = [], groups: GroupBox[] = [];
  model.layers.forEach((l, index) => {
    const z = index * GAP, rs = perLayer[index];
    plates.push({ layer: l.id, name: l.name, index, z, min: [-PLATE_W / 2, -PLATE_D / 2, z - 4], max: [PLATE_W / 2, PLATE_D / 2, z] });
    const total = rs.reduce((s, r) => s + r.w, 0);
    if (!total) return;
    // an island centred on the plate, its area in proportion to what the layer holds
    const f = Math.sqrt(Math.max(0.04, total / maxW)) * 0.94;
    const isl: Rect = { x: -PLATE_W * f / 2, y: -PLATE_D * f / 2, w: PLATE_W * f, h: PLATE_D * f };
    const names = [...new Set(rs.map((r) => r.group))];
    const gRects = treemap(names.map((n) => ({ id: n, w: rs.filter((r) => r.group === n).reduce((s, r) => s + r.w, 0) })), isl);
    for (const n of names) {
      const g = gRects.get(n)!;
      const pad = Math.min(7, g.w * 0.06, g.h * 0.06);
      groups.push({ layer: l.id, name: n, min: [-(g.x + g.w), g.y, z], max: [-g.x, g.y + g.h, z + 1.5] });
      const inner = treemap(rs.filter((r) => r.group === n), { x: g.x + pad, y: g.y + pad, w: g.w - 2 * pad, h: g.h - 2 * pad });
      for (const r of rs.filter((x) => x.group === n)) {
        const t = inner.get(r.id)!;
        const gap = Math.min(1.6, t.w * 0.12, t.h * 0.12);
        // +R is screen-left for the default camera, so mirror x to read left to right
        tiles.push({ id: r.id, kind: r.kind, layer: r.layer, group: r.group, label: r.label, file: r.file, line: r.line,
          min: [-(t.x + t.w - gap), t.y + gap, z + 1.5], max: [-(t.x + gap), t.y + t.h - gap, z + 1.5 + (r.kind === "module" ? TILE_H : TILE_H * 0.6)] });
      }
    }
  });
  const top = (model.layers.length - 1) * GAP + TILE_H;
  const center: Vec3 = [0, 0, top / 2];
  return { tiles, plates, groups, center, radius: Math.hypot(PLATE_W / 2, PLATE_D / 2, top / 2), byId: new Map(tiles.map((t) => [t.id, t])) };
}

/** A short stable fingerprint of a layout, for checking that it did not move. */
export function layoutHash(l: Layout): string {
  let h = 2166136261;
  for (const t of l.tiles) for (const c of `${t.id}|${t.min.map((v) => v.toFixed(2))}|${t.max.map((v) => v.toFixed(2))}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0).toString(16);
}

/** Nearest tile hit by a ray, or null. */
export function pickTile(tiles: Iterable<Tile>, origin: Vec3, dir: Vec3): Tile | null {
  let best: Tile | null = null, bestT = Infinity;
  for (const t of tiles) {
    let t0 = 0, t1 = Infinity;
    for (let a = 0; a < 3 && t0 <= t1; a++) {
      if (Math.abs(dir[a]) < 1e-9) { if (origin[a] < t.min[a] || origin[a] > t.max[a]) t0 = Infinity; continue; }
      let n = (t.min[a] - origin[a]) / dir[a], f = (t.max[a] - origin[a]) / dir[a];
      if (n > f) [n, f] = [f, n];
      t0 = Math.max(t0, n); t1 = Math.min(t1, f);
    }
    if (t0 <= t1 && t0 < bestT) { bestT = t0; best = t; }
  }
  return best;
}

// ── the same model laid flat: layers as horizontal bands, top layer first ──
export interface FlatTile extends Rect { id: string; kind: TileKind; layer: string; group: string; label: string }
export interface Flat { bands: (Rect & { layer: string; name: string; count: number })[]; groups: (Rect & { layer: string; name: string })[]; tiles: FlatTile[] }

/** Bands filling a w x h box, each a treemap of its groups and blocks. `gutter` is the width
 *  kept at the left of each band for its name. `solo` gives the whole box to one layer. */
export function flatLayout(model: Model, w: number, h: number, opts: { solo?: string | null; gutter?: number; head?: number; gap?: number } = {}): Flat {
  const gutter = opts.gutter ?? 0, head = opts.head ?? 0, gap = opts.gap ?? 4;
  const raw = items(model);
  const layers = [...model.layers].reverse().filter((l) => !opts.solo || l.id === opts.solo);
  const weight = layers.map((l) => raw.filter((r) => r.layer === l.id).reduce((s, r) => s + r.w, 0));
  // square-root shares, so a small layer stays readable beside a large one
  const share = weight.map((x) => Math.sqrt(Math.max(x, 1))), sum = share.reduce((a, b) => a + b, 0);
  const usable = h - gap * (layers.length - 1);
  const out: Flat = { bands: [], groups: [], tiles: [] };
  let y = 0;
  layers.forEach((l, i) => {
    const bh = usable * share[i] / sum, rs = raw.filter((r) => r.layer === l.id);
    out.bands.push({ layer: l.id, name: l.name, count: rs.length, x: 0, y, w, h: bh });
    const names = [...new Set(rs.map((r) => r.group))];
    const gRects = treemap(names.map((n) => ({ id: n, w: rs.filter((r) => r.group === n).reduce((s, r) => s + r.w, 0) })), { x: gutter, y, w: w - gutter, h: bh });
    for (const n of names) {
      const g = gRects.get(n)!, hd = g.h > head * 2.5 && g.w > 40 ? head : 0;
      out.groups.push({ layer: l.id, name: n, x: g.x, y: g.y, w: g.w, h: g.h });
      const inner = treemap(rs.filter((r) => r.group === n), { x: g.x + 2, y: g.y + hd + 2, w: g.w - 4, h: g.h - hd - 4 });
      for (const r of rs.filter((x) => x.group === n)) { const t = inner.get(r.id); if (t) out.tiles.push({ id: r.id, kind: r.kind, layer: r.layer, group: r.group, label: r.label, ...t }); }
    }
    y += bh + gap;
  });
  return out;
}
