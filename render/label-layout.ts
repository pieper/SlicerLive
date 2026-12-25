// Force-directed 2D layout for anatomy "label cards" (museum-exhibit tags). Each card is tethered by a
// leader line to a segment's anchor point (its 3D centroid projected to the screen); the layout keeps the
// cards near their anchors, non-overlapping, and on-screen, integrating toward equilibrium each frame so
// they glide smoothly as the camera or specimen moves. Pure + deterministic (no Math.random, no time
// source): the caller drives it with the current anchor pixels + dt, so it unit-tests without a GPU and
// animates in the demo's rAF loop. Positions are CARD CENTRES in CSS pixels.

export interface CardBody {
  x: number; y: number;      // centre (css px)
  vx: number; vy: number;    // velocity (css px / s)
  w: number; h: number;      // card size (css px)
}

export interface LayoutOpts {
  anchorSpring?: number;     // pull toward the anchor (1/s^2 per px)
  repulsion?: number;        // card–card separation strength
  damping?: number;          // velocity retained per second (0..1); lower = more friction
  maxSpeed?: number;         // clamp (css px / s)
  margin?: number;           // keep cards this far inside the viewport (css px)
  gap?: number;              // desired clear space between cards (css px)
  standoff?: number;         // preferred distance of the card centre from its anchor (css px) — no keep-out
  keepOuts?: { x: number; y: number; radius: number }[];  // per-segment projected circles: card i hugs OUTSIDE keepOuts[i], and is pushed off ANY it overlaps
  boundary?: { minX: number; minY: number; maxX: number; maxY: number };  // screen-space AABB of ALL visible data: cards ring OUTSIDE it, toward their anchor (form-fitting, not a circle)
  reserved?: { x: number; y: number; w: number; h: number }[];  // screen rects cards must stay OUT of (logos, on-screen labels)
  ringGap?: number;          // small gap so a card HUGS just outside its segment (css px)
  keepOutForce?: number;     // outward push strength when a card intrudes on any segment
  /** Screen centroid of the WHOLE segmentation. Cards are ordered around the ring by the angle of
   *  their anchor about this point, which is what keeps a label on the same side of the anatomy as
   *  the thing it names and turns the leaders into a fan instead of a cat's cradle. Defaults to the
   *  boundary-box centre, which is only the same point for a symmetric case. */
  fanCenter?: { x: number; y: number };
}

const DEFAULTS: Required<Omit<LayoutOpts, "keepOuts" | "boundary" | "reserved" | "fanCenter">> = {
  anchorSpring: 26, repulsion: 200, damping: 0.86, maxSpeed: 1600, margin: 8, gap: 10, standoff: 96,
  ringGap: 14, keepOutForce: 40,
};

/** Deterministic initial placement: fan the cards out around their anchors on a fixed golden-angle
 *  spiral (index-seeded, no randomness) so the first frame is already spread, then the sim settles it. */
export function seedCards(anchorsPx: { x: number; y: number }[], sizes: { w: number; h: number }[], standoff = DEFAULTS.standoff): CardBody[] {
  const GA = 2.399963229728653;   // golden angle (rad)
  return anchorsPx.map((a, i) => {
    const ang = i * GA;
    return { x: a.x + Math.cos(ang) * standoff, y: a.y + Math.sin(ang) * standoff, vx: 0, vy: 0, w: sizes[i].w, h: sizes[i].h };
  });
}

/** Do two leader lines cross? Proper segment intersection by orientation sign. */
function segmentsCross(
  p1: { x: number; y: number }, p2: { x: number; y: number },
  q1: { x: number; y: number }, q2: { x: number; y: number },
): boolean {
  const d = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }) =>
    Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  const d1 = d(p1, p2, q1), d2 = d(p1, p2, q2), d3 = d(q1, q2, p1), d4 = d(q1, q2, p2);
  return d1 !== d2 && d3 !== d4 && d1 !== 0 && d2 !== 0 && d3 !== 0 && d4 !== 0;
}

/** Swap the POSITIONS of card pairs whose leader lines cross (2-opt). Every swap strictly shortens
 *  the pair's total leader length, so this cannot cycle — the same reason 2-opt terminates on a
 *  tour. The angular slot ordering already produces a fan in the common case; this cleans up the
 *  residue, where two anchors at very different depths want the same side of the ring.
 *  Returns how many swaps it made. */
export function uncrossLeaders(
  cards: CardBody[],
  anchorsPx: { x: number; y: number }[],
  passes = 4,
): number {
  let swaps = 0;
  for (let p = 0; p < passes; p++) {
    let moved = 0;
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        if (!segmentsCross(anchorsPx[i], cards[i], anchorsPx[j], cards[j])) continue;
        const a = cards[i], b = cards[j];
        [a.x, b.x] = [b.x, a.x];
        [a.y, b.y] = [b.y, a.y];
        a.vx = a.vy = b.vx = b.vy = 0;   // a teleport must not carry the old momentum
        moved++; swaps++;
      }
    }
    if (!moved) break;
  }
  return swaps;
}

/** Run the sim to its fixed point, then stop it dead. Used the first time a card set is laid out,
 *  so it is DRAWN already settled instead of animating in from the seed — the arrival animation
 *  carries no information and reads as noise. Deterministic: fixed step, fixed iteration cap. */
export function settleLayout(
  cards: CardBody[],
  anchorsPx: { x: number; y: number }[],
  viewport: { w: number; h: number },
  opts: LayoutOpts = {},
  maxIters = 600,
): void {
  const STEP = 1 / 60;
  const run = (iters: number) => {
    for (let i = 0; i < iters; i++) {
      layoutStep(cards, anchorsPx, viewport, STEP, opts);
      let ms = 0;
      for (const c of cards) ms = Math.max(ms, Math.hypot(c.vx, c.vy));
      if (ms < 1.0) return;
    }
  };
  run(maxIters);
  // Untangle, then let the sim re-seat the swapped pair before anyone sees it.
  if (uncrossLeaders(cards, anchorsPx)) run(Math.floor(maxIters / 3));
  for (const c of cards) { c.vx = 0; c.vy = 0; }
}

/** One integration step. Mutates `cards` in place. `dt` in seconds (clamped for stability). */
export function layoutStep(
  cards: CardBody[],
  anchorsPx: { x: number; y: number }[],
  viewport: { w: number; h: number },
  dtSec: number,
  opts: LayoutOpts = {},
): void {
  const o = { ...DEFAULTS, ...opts };
  const dt = Math.min(Math.max(dtSec, 0), 0.05);   // cap the step so a long frame can't explode the sim
  if (dt === 0) return;
  const n = cards.length;
  const fx = new Float64Array(n), fy = new Float64Array(n);

  // Anchor spring. With per-segment keep-out circles (each segment's projected bounds), pull card i to a
  // point just OUTSIDE its own segment (keepOuts[i]) on the side AWAY from the rest of the anatomy — so the
  // card HUGS its segment without covering it, leader line short. Without keep-outs, sit `standoff` off the
  // pin. A separate push shoves a card off ANY segment circle it intrudes on (never obscure a rendering).
  const kos = o.keepOuts;
  const GA = 2.399963229728653;
  let gx = 0, gy = 0;
  if (kos && kos.length) { for (const k of kos) { gx += k.x; gy += k.y; } gx /= kos.length; gy /= kos.length; }

  // With MANY cards on the boundary, targeting each card's own anchor direction piles clusters of
  // co-located segments (e.g. the vertebrae, the heart chambers) into one corner where the viewport clamp
  // pins them overlapping. Instead give each card an EVENLY-SPACED slot around the box perimeter, ordered
  // by anchor angle — locality is preserved (neighbours keep neighbouring slots) but no two cards ever
  // target the same point, so they can't stack. Kept for small counts is the direct anchor-direction ring.
  let slotArc: Float64Array | null = null;   // per-card target arc length along the ring perimeter
  let slotRX = 0, slotRY = 0, slotOriginX = 0, slotOriginY = 0;
  // Perimeter slots are used whenever there is a boundary — not just for crowded sets. Even four
  // cards read better fanned in anchor-angle order than parked on whichever side each anchor faces.
  if (o.boundary && n > 1) {
    const bnd = o.boundary;
    const fc = o.fanCenter ?? { x: (bnd.minX + bnd.maxX) / 2, y: (bnd.minY + bnd.maxY) / 2 };
    const bcx = fc.x, bcy = fc.y;
    slotRX = (bnd.maxX - bnd.minX) / 2 + o.ringGap;
    slotRY = (bnd.maxY - bnd.minY) / 2 + o.ringGap;
    // The ring is anchored on the BOX centre; only the ORDER around it comes from the fan centre.
    const boxCx = (bnd.minX + bnd.maxX) / 2, boxCy = (bnd.minY + bnd.maxY) / 2;
    slotOriginX = boxCx; slotOriginY = boxCy;
    let P = 2 * (2 * slotRX + 2 * slotRY);
    const order = Array.from({ length: n }, (_, i) => i)
      .sort((i, j) => Math.atan2(anchorsPx[i].y - bcy, anchorsPx[i].x - bcx) - Math.atan2(anchorsPx[j].y - bcy, anchorsPx[j].x - bcx));
    // Each card claims arc length = its own footprint (+gap); leftover perimeter is shared out EVENLY so
    // cards spread into the free space instead of a wide pair clinging while narrow cards sit with slack.
    const foot = order.map((idx) => Math.max(cards[idx].w, cards[idx].h) + o.gap);
    let total = 0; for (const f of foot) total += f;
    // The ring has to be big enough to HOLD the cards. Hugging the box is right when the specimen
    // fills the view, but zoomed out it shrinks to a stamp and every card would be crammed onto a
    // tiny perimeter — overlapping each other and spilling back over the anatomy. Grow the ring
    // until its perimeter fits the footprints (capped to the viewport, which is the real limit).
    if (total > P && P > 0) {
      const grow = total / P;
      const maxRX = Math.max(slotRX, viewport.w / 2 - o.margin), maxRY = Math.max(slotRY, viewport.h / 2 - o.margin);
      slotRX = Math.min(maxRX, slotRX * grow);
      slotRY = Math.min(maxRY, slotRY * grow);
      P = 2 * (2 * slotRX + 2 * slotRY);
    }
    const extra = Math.max(0, P - total) / n;   // even breathing room per card
    slotArc = new Float64Array(n);
    let acc = 0;
    for (let k = 0; k < n; k++) { acc += (foot[k] + extra) / 2; slotArc[order[k]] = acc % P; acc += (foot[k] + extra) / 2; }
  }
  for (let i = 0; i < n; i++) {
    const a = anchorsPx[i], c = cards[i];
    const halfDiag = 0.5 * Math.hypot(c.w, c.h);            // centre must clear a circle by this much
    const bnd = o.boundary;
    const own = kos && kos[i];
    let tx: number, ty: number;
    if (bnd) {
      const bcx = (bnd.minX + bnd.maxX) / 2, bcy = (bnd.minY + bnd.maxY) / 2;
      const bhx = (bnd.maxX - bnd.minX) / 2, bhy = (bnd.maxY - bnd.minY) / 2;
      if (slotArc) {
        // MANY cards: footprint-weighted PERIMETER slots on the ring rectangle just outside the box, ordered
        // by anchor angle. Uniform LINEAR spacing (angular spacing would bunch on the long vertical sides).
        const RX = slotRX, RY = slotRY, W = 2 * RX, H = 2 * RY;
        let s = slotArc[i];   // arc length clockwise from the top-left corner
        let rx: number, ry: number, nx: number, ny: number;
        if (s < W) { rx = -RX + s; ry = -RY; nx = 0; ny = -1; }                       // top
        else if ((s -= W) < H) { rx = RX; ry = -RY + s; nx = 1; ny = 0; }             // right
        else if ((s -= H) < W) { rx = RX - s; ry = RY; nx = 0; ny = 1; }              // bottom
        else { s -= W; rx = -RX; ry = RY - s; nx = -1; ny = 0; }                      // left
        tx = slotOriginX + rx + nx * halfDiag; ty = slotOriginY + ry + ny * halfDiag;  // push out so the card clears the box
      } else {
        // FEW cards: ring in the card's own anchor direction (keeps the leader short).
        let dirx = a.x - bcx, diry = a.y - bcy; let dl = Math.hypot(dirx, diry);
        if (dl < 1e-2) { dirx = Math.cos(i * GA); diry = Math.sin(i * GA); dl = 1; }
        dirx /= dl; diry /= dl;
        const tEdge = Math.min(bhx / Math.max(Math.abs(dirx), 1e-4), bhy / Math.max(Math.abs(diry), 1e-4));
        const Rr = tEdge + halfDiag + o.ringGap;
        tx = bcx + dirx * Rr; ty = bcy + diry * Rr;
      }
    } else if (own) {
      let dirx = own.x - gx, diry = own.y - gy;             // outward: away from the anatomy's overall centre
      let dl = Math.hypot(dirx, diry);
      if (dl < 1e-2) { dirx = Math.cos(i * GA); diry = Math.sin(i * GA); dl = 1; }   // lone/central segment: fan out
      dirx /= dl; diry /= dl;
      const R = own.radius + halfDiag + o.ringGap;          // hug: just outside the segment
      tx = own.x + dirx * R; ty = own.y + diry * R;
    } else {
      const dx = c.x - a.x, dy = c.y - a.y, d = Math.hypot(dx, dy) || 1;
      tx = a.x + (dx / d) * o.standoff; ty = a.y + (dy / d) * o.standoff;
    }
    fx[i] += (tx - c.x) * o.anchorSpring;
    fy[i] += (ty - c.y) * o.anchorSpring;
    // push OUT of the screen-space AABB (to the nearest edge) so no card sits over any visible data
    if (o.boundary) {
      const k = o.boundary;
      const bcx = (k.minX + k.maxX) / 2, bcy = (k.minY + k.maxY) / 2;
      const bhx = (k.maxX - k.minX) / 2 + halfDiag, bhy = (k.maxY - k.minY) / 2 + halfDiag;
      const penx = bhx - Math.abs(c.x - bcx), peny = bhy - Math.abs(c.y - bcy);
      if (penx > 0 && peny > 0) {   // card centre inside the expanded box → eject along least penetration
        if (penx < peny) fx[i] += Math.sign(c.x - bcx || 1) * penx * o.keepOutForce;
        else fy[i] += Math.sign(c.y - bcy || 1) * peny * o.keepOutForce;
      }
    }
    // push the card fully OUT of any reserved rect (logo, on-screen text labels) it overlaps. Firmer than
    // the segment keep-out (these must never be covered), so it wins over the perimeter-slot spring.
    if (o.reserved) for (const r of o.reserved) {
      const rcx = r.x + r.w / 2, rcy = r.y + r.h / 2;
      const px = (c.w + r.w) / 2 + o.gap - Math.abs(c.x - rcx);
      const py = (c.h + r.h) / 2 + o.gap - Math.abs(c.y - rcy);
      if (px > 0 && py > 0) {
        const F = o.keepOutForce * 2.5;
        if (px < py) fx[i] += Math.sign(c.x - rcx || 1) * px * F;
        else fy[i] += Math.sign(c.y - rcy || 1) * py * F;
      }
    }
    // push the card off ANY segment circle it overlaps (don't obscure that rendering)
    if (kos) for (const k of kos) {
      let dx = c.x - k.x, dy = c.y - k.y; let d = Math.hypot(dx, dy);
      if (d < 1e-3) { dx = Math.cos(i * GA); dy = Math.sin(i * GA); d = 1; }
      const need = k.radius + halfDiag;
      if (d < need) { const push = (need - d) * o.keepOutForce; fx[i] += (dx / d) * push; fy[i] += (dy / d) * push; }
    }
  }

  // Card–card separation — when two padded AABBs overlap, push apart along the axis of LEAST penetration
  // with a force LINEAR in the penetration depth. This rests exactly at "just touching" (force → 0 as the
  // overlap closes), so cards gently spread instead of settling into a shallow overlap. (A centre-line
  // 1/d² force fails here: two wide cards stacked vertically have a large centre distance, so its
  // magnitude collapses and the anchor spring wins — the overlap the user was seeing.)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = cards[i], b = cards[j];
      const ox = (a.w + b.w) / 2 + o.gap - Math.abs(a.x - b.x);
      const oy = (a.h + b.h) / 2 + o.gap - Math.abs(a.y - b.y);
      if (ox <= 0 || oy <= 0) continue;                 // not overlapping
      if (ox <= oy) {
        const s = Math.sign(a.x - b.x || (i - j) || 1), f = o.repulsion * ox;
        fx[i] += s * f; fx[j] -= s * f;
      } else {
        const s = Math.sign(a.y - b.y || (i - j) || 1), f = o.repulsion * oy;
        fy[i] += s * f; fy[j] -= s * f;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const c = cards[i];
    c.vx = (c.vx + fx[i] * dt) * Math.pow(o.damping, dt / (1 / 60));
    c.vy = (c.vy + fy[i] * dt) * Math.pow(o.damping, dt / (1 / 60));
    const sp = Math.hypot(c.vx, c.vy);
    if (sp > o.maxSpeed) { c.vx = (c.vx / sp) * o.maxSpeed; c.vy = (c.vy / sp) * o.maxSpeed; }
    c.x += c.vx * dt; c.y += c.vy * dt;

    // Keep the whole card inside the viewport (hard clamp on position + kill outward velocity).
    const hw = c.w / 2 + o.margin, hh = c.h / 2 + o.margin;
    if (c.x < hw) { c.x = hw; if (c.vx < 0) c.vx = 0; }
    else if (c.x > viewport.w - hw) { c.x = viewport.w - hw; if (c.vx > 0) c.vx = 0; }
    if (c.y < hh) { c.y = hh; if (c.vy < 0) c.vy = 0; }
    else if (c.y > viewport.h - hh) { c.y = viewport.h - hh; if (c.vy > 0) c.vy = 0; }
  }

  // Positional de-overlap (HARD constraint). The force terms above settle NEAR a non-overlapping layout but
  // competing springs can leave a slight resting overlap (the "clinging" cards) or a sliver over the chrome.
  // A few Gauss–Seidel relaxation sweeps move cards directly apart / off the reserved rects each frame, so
  // by the time the view goes dormant nothing actually covers another card or a label. It's a no-op at a
  // clean equilibrium, so it doesn't perturb a settled layout.
  for (let iter = 0; iter < 4; iter++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = cards[i], b = cards[j];
        const ox = (a.w + b.w) / 2 + o.gap - Math.abs(a.x - b.x);
        const oy = (a.h + b.h) / 2 + o.gap - Math.abs(a.y - b.y);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        if (ox <= oy) { const m = (Math.sign(a.x - b.x || (i - j) || 1) * ox) / 2; a.x += m; b.x -= m; }
        else { const m = (Math.sign(a.y - b.y || (i - j) || 1) * oy) / 2; a.y += m; b.y -= m; }
      }
    }
    if (o.reserved) for (let i = 0; i < n; i++) {
      const c = cards[i];
      for (const r of o.reserved) {
        const rcx = r.x + r.w / 2, rcy = r.y + r.h / 2;
        const px = (c.w + r.w) / 2 + o.gap - Math.abs(c.x - rcx);
        const py = (c.h + r.h) / 2 + o.gap - Math.abs(c.y - rcy);
        if (px > 0 && py > 0) { moved = true; if (px < py) c.x += Math.sign(c.x - rcx || 1) * px; else c.y += Math.sign(c.y - rcy || 1) * py; }
      }
    }
    for (let i = 0; i < n; i++) {
      const c = cards[i], hw = c.w / 2 + o.margin, hh = c.h / 2 + o.margin;
      c.x = Math.min(Math.max(c.x, hw), viewport.w - hw);
      c.y = Math.min(Math.max(c.y, hh), viewport.h - hh);
    }
    if (!moved) break;
  }
}

/** Overlap area of two cards' padded AABBs — 0 when clear. Exposed for tests/introspection. */
export function overlapArea(a: CardBody, b: CardBody, gap = 0): number {
  const ox = (a.w + b.w) / 2 + gap - Math.abs(a.x - b.x);
  const oy = (a.h + b.h) / 2 + gap - Math.abs(a.y - b.y);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}
