// Segment label cards — a reusable overlay that puts a museum-exhibit "card" on each segment of a loaded
// segmentation (name + coded terminology; click to expand voxels/volume/HU + Isolate/Hide/Reset). Wraps
// CardOverlay (render/label-cards.ts) with the per-segment stat + terminology + keep-out plumbing so any
// 3D demo (cards, SEGRoulette, …) can add it in a few lines: build a font atlas once, mountSegmentCards
// onto the 3D canvas + camera, call setScene() on load, and draw() inside the demo's 3D frame callback.

import type { Gpu } from "./device.ts";
import type { Vec3 } from "./mat4.ts";
import type { VtkCamera } from "./vtk-camera.ts";
import type { FontAtlas } from "./sdf-text.ts";
import { CardOverlay, type CardSpec, type CardStyle } from "./label-cards.ts";

interface CodedEntry { scheme: string; value: string; meaning: string }
interface SegTerm { type?: CodedEntry | null; region?: CodedEntry | null }
export interface CtLike { vol: Int16Array | Float32Array; dims: [number, number, number]; ijkToRAS: number[]; modality?: string }
export interface SegLike { lab: Uint8Array; terminology?: Record<number, SegTerm> }
export interface SegmentInfo { num: number; name: string; color: [number, number, number]; voxels: number }

/** Coded terminology → a body line under the name: a meaning that ADDS to the name (region / a differing
 *  type), else the code (e.g. "SRT T-71000"), so it never just echoes the label. Undefined when absent. */
function bodyText(term: SegTerm | undefined, name: string): string | undefined {
  if (!term || (!term.type && !term.region)) return undefined;
  const norm = (t?: string) => (t ?? "").trim().toLowerCase();
  const parts: string[] = [];
  if (term.type?.meaning && norm(term.type.meaning) !== norm(name)) parts.push(term.type.meaning);
  if (term.region?.meaning && norm(term.region.meaning) !== norm(name) && norm(term.region.meaning) !== norm(term.type?.meaning)) parts.push(term.region.meaning);
  if (!parts.length && term.type) parts.push(`${term.type.scheme} ${term.type.value}`.trim());
  return parts.length ? parts.join(" · ") : undefined;
}

interface Geom { corners: Vec3[] }
/** One pass over the labelmap: per-segment centroid (RAS anchor), voxel count, volume (cc), HU mean/std
 *  (CT), and ijk bbox corners (for the tight keep-out circle). Returns the ≤maxCards largest segments. */
function build(ct: CtLike, seg: SegLike, segments: SegmentInfo[], maxCards: number, thumbs?: (num: number) => CardSpec["thumbs"]): { specs: CardSpec[]; geom: Geom[] } {
  const [nx, ny, nz] = ct.dims, M = ct.ijkToRAS;
  const isCT = (ct.modality ?? "CT") === "CT";
  const wanted = new Set([...segments].sort((a, b) => b.voxels - a.voxels).slice(0, maxCards).map((s) => s.num));
  const acc = new Map<number, { n: number; x: number; y: number; z: number; s: number; s2: number; lo: Vec3; hi: Vec3 }>();
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const idx = (k * ny + j) * nx + i, v = seg.lab[idx]; if (!v || !wanted.has(v)) continue;
    let e = acc.get(v); if (!e) { e = { n: 0, x: 0, y: 0, z: 0, s: 0, s2: 0, lo: [i, j, k], hi: [i, j, k] }; acc.set(v, e); }
    e.n++; e.x += i; e.y += j; e.z += k;
    if (i < e.lo[0]) e.lo[0] = i; if (j < e.lo[1]) e.lo[1] = j; if (k < e.lo[2]) e.lo[2] = k;
    if (i > e.hi[0]) e.hi[0] = i; if (j > e.hi[1]) e.hi[1] = j; if (k > e.hi[2]) e.hi[2] = k;
    if (isCT) { const hu = ct.vol[idx]; e.s += hu; e.s2 += hu * hu; }
  }
  const voxMm3 = Math.abs(M[0] * (M[5] * M[10] - M[6] * M[9]) - M[1] * (M[4] * M[10] - M[6] * M[8]) + M[2] * (M[4] * M[9] - M[5] * M[8]));
  const ras = (i: number, j: number, k: number): Vec3 => [M[0] * i + M[1] * j + M[2] * k + M[3], M[4] * i + M[5] * j + M[6] * k + M[7], M[8] * i + M[9] * j + M[10] * k + M[11]];
  const term = seg.terminology ?? {};
  const specs: CardSpec[] = [], geom: Geom[] = [];
  for (const s of segments) {
    const e = acc.get(s.num); if (!e) continue;
    const c = ras(e.x / e.n, e.y / e.n, e.z / e.n);
    const hu = isCT ? { mean: e.s / e.n, std: Math.sqrt(Math.max(0, e.s2 / e.n - (e.s / e.n) ** 2)) } : undefined;
    specs.push({ anchorRAS: c, id: s.num, title: s.name, subtitle: bodyText(term[s.num], s.name), swatch: s.color, thumbs: thumbs?.(s.num), stat: { voxels: e.n, volumeCc: (e.n * voxMm3) / 1000, hu } });
    const [lx, ly, lz] = e.lo, [hx, hy, hz] = e.hi;
    geom.push({ corners: [[lx, ly, lz], [hx, ly, lz], [lx, hy, lz], [hx, hy, lz], [lx, ly, hz], [hx, ly, hz], [lx, hy, hz], [hx, hy, hz]].map(([i, j, k]) => ras(i, j, k)) });
  }
  return { specs, geom };
}

export interface SegmentCards {
  /** (Re)build cards from a freshly loaded case. Pass null to clear. */
  setScene(ct: CtLike | null, seg: SegLike | null, segments: SegmentInfo[]): void;
  /** Draw the cards over the 3D view — call inside the host's 3D frame callback. Returns whether the
   *  layout is still moving (host should keep the loop alive one more frame). */
  draw(view: GPUTextureView, w: number, h: number, dpr: number, dtSec: number): boolean;
  clear(): void;
  count(): number;
  /** CSS-space centre of card i (for tests/introspection); null if not laid out yet. */
  bodyCss(i: number): { x: number; y: number } | null;
  /** Does a standing card already exist for this segment? The probe asks before adding its own. */
  has(num: number): boolean;
  /** Ring one segment's standing card as "under the cursor" (null clears). */
  setHighlight(num: number | null): void;
}

/** Wire a CardOverlay to a 3D canvas + camera. `apply` performs an Isolate/Hide/Reset on the host's
 *  segmentation; `redraw` kicks the host's 3D loop after an interaction. Click handling is capture-phase
 *  so a click that lands on a card never starts a camera orbit. */
export function mountSegmentCards(gpu: Gpu, format: GPUTextureFormat, font: FontAtlas, canvas: HTMLCanvasElement, camera: VtkCamera, hooks: {
  apply: (id: number, action: "isolate" | "hide" | "reset", segments: SegmentInfo[]) => void;
  redraw: () => void;
  style?: CardStyle;
  maxCards?: number;         // full cards shown when few segments (default 12)
  compactThreshold?: number; // > this many visible segments → collapse to colour blots (default 10)
  maxCardsCompact?: number;  // mini cards shown in compact mode (default 30)
  reserved?: () => { x: number; y: number; w: number; h: number }[];   // DEVICE-px rects (canvas-relative) cards must avoid: logo, on-screen labels
  segVisible?: (num: number) => boolean;   // hide a card when its segment is not visible (opacity 0)
  /** AP + lateral silhouettes for a segment's card. Omit for cards without them. */
  thumbs?: (num: number) => { ap: Uint8ClampedArray; lat: Uint8ClampedArray; size: number } | undefined;
}): SegmentCards {
  const overlay = new CardOverlay(gpu, format, font, hooks.style);
  const dpr = globalThis.devicePixelRatio || 1;
  let geom: Geom[] = [];
  let segs: SegmentInfo[] = [];
  let sceneBox: Vec3[] = [];   // the volume's 8 RAS corners → keep cards outside the whole data's screen AABB

  const px = (e: PointerEvent) => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr }; };
  let down: { x: number; y: number; hit: boolean } | null = null;
  canvas.addEventListener("pointerdown", (e) => {
    const p = px(e);
    if (overlay.hitTest(p.x, p.y)) { down = { x: e.clientX, y: e.clientY, hit: true }; e.stopPropagation(); canvas.setPointerCapture(e.pointerId); }
    else down = { x: e.clientX, y: e.clientY, hit: false };
  }, true);
  canvas.addEventListener("pointerup", (e) => {
    if (down?.hit && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 5) {
      const p = px(e), h = overlay.hitTest(p.x, p.y);
      if (h) { if (h.action === "toggle") overlay.toggle(h.index); else { const spec = overlay.spec(h.index); if (spec?.id != null) hooks.apply(spec.id, h.action, segs); } hooks.redraw(); }
    }
    down = null;
  }, true);

  return {
    setScene(ct, seg, segments) {
      segs = segments;
      if (!ct || !seg) { geom = []; sceneBox = []; overlay.setCards([], dpr); return; }
      const compact = segments.length > (hooks.compactThreshold ?? 10);
      const cap = compact ? (hooks.maxCardsCompact ?? 15) : (hooks.maxCards ?? 12);
      const r = build(ct, seg, segments, cap, hooks.thumbs);
      geom = r.geom; overlay.setCards(r.specs, dpr, compact);
      const [nx, ny, nz] = ct.dims, M = ct.ijkToRAS;
      const ras = (i: number, j: number, k: number): Vec3 => [M[0] * i + M[1] * j + M[2] * k + M[3], M[4] * i + M[5] * j + M[6] * k + M[7], M[8] * i + M[9] * j + M[10] * k + M[11]];
      sceneBox = [[0, 0, 0], [nx, 0, 0], [0, ny, 0], [nx, ny, 0], [0, 0, nz], [nx, 0, nz], [0, ny, nz], [nx, ny, nz]].map(([i, j, k]) => ras(i, j, k));
    },
    draw(view, w, h, _dpr, dt) {
      if (!geom.length) return false;
      // Form-fitting keep-out: project the volume's 8 corners → a screen-space AABB (a tall body gives a
      // tall rectangle, not a fat circle). Cards ring OUTSIDE it, out to the sides, clamped on-screen.
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const c of sceneBox) { const p = camera.worldToDisplay(c, w, h); if (p.depth <= 0) continue; minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
      const reserved = hooks.reserved?.();
      const sv = hooks.segVisible;
      const shown = geom.map((_, i) => { const id = overlay.spec(i)?.id; return id == null || !sv ? true : sv(id); });
      let extra;
      if (Number.isFinite(minX)) {
        const bnd = { minX: Math.max(minX, 0), minY: Math.max(minY, 0), maxX: Math.min(maxX, w), maxY: Math.min(maxY, h) };
        // How many cards actually FIT in the margin outside the anatomy? Cards are only legible
        // where they are not over a segment, so the count follows the free space rather than a
        // constant: filling the screen with the specimen leaves room for none, and zooming out
        // earns them back. Capacity is estimated from the four margin strips, using the largest
        // card so the estimate errs toward too few rather than a shelf of overlapping tags.
        let cw = 0, ch = 0;
        for (let i = 0; i < overlay.count(); i++) { const b = overlay.cardSize(i); if (b) { cw = Math.max(cw, b.w); ch = Math.max(ch, b.h); } }
        const gap = 8 * dpr;
        const strip = (thickness: number, along: number, cardAcross: number, cardAlong: number) =>
          Math.max(0, Math.floor(thickness / (cardAcross + gap))) * Math.max(0, Math.floor(along / (cardAlong + gap)));
        const cap = cw > 0 && ch > 0
          ? strip(bnd.minX, h, cw, ch) + strip(w - bnd.maxX, h, cw, ch) +
            strip(bnd.minY, w, ch, cw) + strip(h - bnd.maxY, w, ch, cw)
          : overlay.count();
        // Keep the LARGEST segments when space is short — the big structures are the ones a viewer
        // is orienting by, and a sliver's tag is the least missed.
        if (cap < overlay.count()) {
          const order = geom.map((_, i) => i)
            .filter((i) => shown[i])
            .sort((a, b2) => (overlay.spec(b2)?.stat?.voxels ?? 0) - (overlay.spec(a)?.stat?.voxels ?? 0));
          for (const i of order.slice(Math.max(0, cap))) shown[i] = false;
        }
        // Order the ring by anchor angle about the SEGMENTATION's screen centroid (not the box
        // centre): that is what puts a label on the same side of the anatomy as the thing it names.
        let fx = 0, fy = 0, fn = 0;
        for (let i = 0; i < overlay.count(); i++) {
          if (!shown[i]) continue;
          const sp = overlay.spec(i); if (!sp) continue;
          const q = camera.worldToDisplay(sp.anchorRAS, w, h);
          if (q.depth <= 0) continue;
          fx += q.x; fy += q.y; fn++;
        }
        extra = { boundary: bnd, reserved, shown, ringGap: 22 * dpr, fanCenter: fn ? { x: fx / fn, y: fy / fn } : undefined };
      } else extra = { reserved, shown };
      overlay.render(view, camera, { w, h, dpr }, dt, undefined, extra);
      return !overlay.settled();
    },
    clear() { geom = []; sceneBox = []; overlay.setCards([], dpr); },
    count() { return geom.length; },
    bodyCss(i) { const b = overlay.body(i); return b ? { x: b.x / dpr, y: b.y / dpr } : null; },
    has(num) { return overlay.hasId(num); },
    setHighlight(num) { overlay.setHighlight(num); },
  };
}
