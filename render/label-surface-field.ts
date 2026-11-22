// LabelSurfaceField — ray-casts the surfaces LabelSurfaceBaker prepares: every shown segment of a
// labelmap as a closed surface of its own colour and opacity, in one field. The WebGPU counterpart of
// the ray-casting shader of Slicer/Slicer#9570 (vtkSegmentationLabelmapSurfaceMapper), adapted to this
// renderer's interval sampling (Field.intervalSampling): each call gets the stretch of ray since this
// field's previous sample and composites, front to back, everything it crosses there:
//
//   - the OUTER surface (zero of the baked surface function): found by bisection, lit with the
//     gradient of that function, coloured by the segment the point is in;
//   - the WALL between two segments, where the ray inside the surface passes from one to the other:
//     found where their shares are equal (bisection on the share difference), lit with the gradient of
//     that difference, and drawn as TWO faces — the face of the segment the ray leaves, then the face of
//     the segment it enters — so each segment reads as a closed surface of its own opacity, as two
//     touching closed-surface models would.
//
// Colour and opacity are looked up per face in a 256 × 1 palette texture; nothing is blended across a
// seam except over about one pixel, for antialiasing. Rays leap over empty space on the sharp distance,
// and inside the surface over the 4-voxel blocks that hold no wall.
//
// Options a viewer has to judge by eye, live (scene.syncUniforms() + redraw):
//   walls      — show the walls between touching segments (off: one merged surface, as the outer
//                SegmentField draws it);
//   bothFaces  — where a see-through segment meets an opaque one, draw the see-through one's face too
//                (Slicer #9570: yes; Albula's solid look: no);
//   seamPx     — width, in pixels, of the colour transition between two segments on the outer surface
//                (0 = a hard switch).
//
// With `clippable`, the scene's ROI clip planes cut the segments as solids: where a plane passes
// through a segment, the cut is a face of that segment (a cap), as SegmentField's outer solid does.

import type { Field } from "./fields.ts";
import { patientToTextureFromIjkToRAS, type Vec3, volumeAABBFromIjkToRAS, type Mat4 } from "./mat4.ts";
import { LABEL_SURFACE_BLOCK, type LabelSurfaceBaker } from "./label-surface-bake.ts";

export interface LabelSurfaceFieldOpts {
  opacity?: number;                              // multiplies every segment's palette opacity
  shade?: [number, number, number, number];      // ka, kd, ks, shininess — SegmentField's default
  walls?: boolean;
  bothFaces?: boolean;
  seamPx?: number;
  clippable?: boolean;                           // ROI clip planes cut the segments, with caps (default false)
}

export class LabelSurfaceField implements Field {
  readonly kind = "lsf";
  readonly bindingCount = 4;                     // surface (3d, linear), shares (3d), wall blocks (3d u32), palette (2d)
  readonly clippable: boolean;
  readonly providesSkip = true;
  readonly intervalSampling = true;
  private p2t: Mat4;
  private box: [Vec3, Vec3];
  private minSp: number;
  private maxSp: number;
  private opacity: number;
  private shade: [number, number, number, number];
  private walls: boolean;
  private bothFaces: boolean;
  private seamPx: number;

  constructor(private baker: LabelSurfaceBaker, opts: LabelSurfaceFieldOpts = {}) {
    this.p2t = patientToTextureFromIjkToRAS(baker.ijkToRAS, baker.dims);
    this.box = volumeAABBFromIjkToRAS(baker.ijkToRAS, baker.dims);
    this.minSp = Math.min(...baker.spacing);
    this.maxSp = Math.max(...baker.spacing);
    this.opacity = opts.opacity ?? 1;
    this.shade = opts.shade ?? [0.20, 0.85, 0.30, 32];
    this.walls = opts.walls ?? true;
    this.bothFaces = opts.bothFaces ?? true;
    this.seamPx = opts.seamPx ?? 1;
    this.clippable = opts.clippable ?? false;
  }

  setOpacity(o: number) { this.opacity = Math.max(0, Math.min(1, o)); }
  setWalls(on: boolean) { this.walls = on; }
  setBothFaces(on: boolean) { this.bothFaces = on; }
  setSeamPx(px: number) { this.seamPx = Math.max(0, px); }

  uniformFloats() { return 40; }   // p2t(16) + dims(4) + opts(4) + shade(4) + skip(4) + bmin(4) + bmax(4)
  aabb(): [Vec3, Vec3] { return this.box; }
  // Half a voxel, as SegmentField (the renderer steps at 0.7 of this), so the two cost the same per
  // step. Smoothing can leave a one-voxel sheet a fraction of a voxel thick; the shader probes inside
  // a step that could hold one (sample_field), rather than every step being that fine.
  sampleStep(): number { return 0.5 * this.minSp; }

  structMembers(s: number): string {
    return [
      `  lsf${s}_p2t : mat4x4<f32>,`,
      `  lsf${s}_dims : vec4<f32>,`,    // padded grid dims, min spacing (mm)
      `  lsf${s}_opts : vec4<f32>,`,    // opacity, walls, both faces, seam px
      `  lsf${s}_shade : vec4<f32>,`,   // ka, kd, ks, shininess
      `  lsf${s}_skip : vec4<f32>,`,    // margin (mm), max spacing, block size, min spacing
      `  lsf${s}_bmin : vec4<f32>,`,
      `  lsf${s}_bmax : vec4<f32>,`,
    ].join("\n");
  }

  declareBindings(s: number, base: number): string {
    return [
      `@group(0) @binding(${base}) var t_lsd${s} : texture_3d<f32>;`,
      `@group(0) @binding(${base + 1}) var t_lsl${s} : texture_3d<f32>;`,
      `@group(0) @binding(${base + 2}) var t_lsb${s} : texture_3d<u32>;`,
      `@group(0) @binding(${base + 3}) var t_lsp${s} : texture_2d<f32>;`,
    ].join("\n");
  }

  skipWGSL(s: number): string {
    return /* wgsl */ `
fn skip_lsf${s}(wp : vec3<f32>) -> f32 {
  let t = lsf${s}_tex(wp);
  if (any(t < vec3<f32>(0.0)) || any(t > vec3<f32>(1.0))) {
    // Outside the grid: leap only to its box.
    let cen = (u_material.lsf${s}_bmin.xyz + u_material.lsf${s}_bmax.xyz) * 0.5;
    let ext = (u_material.lsf${s}_bmax.xyz - u_material.lsf${s}_bmin.xyz) * 0.5;
    let q = abs(transform_point_lsf${s}(wp) - cen) - ext;
    return max(0.0, length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0));
  }
  // The SHARP distance (.g): smoothing moves the rendered surface by up to the margin from it.
  let sharp = textureSampleLevel(t_lsd${s}, s_lin, t, 0.0).g;
  if (abs(sharp) > 500.0) { return 0.0; }
  var leap = max(0.0, abs(sharp) - u_material.lsf${s}_skip.x);
  if (sharp < 0.0 && u_material.lsf${s}_opts.y > 0.5 && leap > 0.0) {
    // Inside: the next thing may be a wall. A block that holds no voxel near a wall (in it or one voxel
    // around it) holds no wall, so the ray may leap to the edge of the block it is in.
    let gp = t * u_material.lsf${s}_dims.xyz - vec3<f32>(0.5);
    let nv = clamp(vec3<i32>(floor(gp + vec3<f32>(0.5))), vec3<i32>(0), vec3<i32>(u_material.lsf${s}_dims.xyz) - vec3<i32>(1));
    let b = nv / ${LABEL_SURFACE_BLOCK};
    if (textureLoad(t_lsb${s}, b, 0).r != 0u) { return 0.0; }
    let lo = vec3<f32>(b * ${LABEL_SURFACE_BLOCK}) - vec3<f32>(0.5);
    let dv = min(gp - lo, lo + vec3<f32>(${LABEL_SURFACE_BLOCK}.0) - gp);
    leap = min(leap, max(0.0, min(dv.x, min(dv.y, dv.z))) * u_material.lsf${s}_skip.w);
  }${this.clippable ? `
  if (sharp < 0.0) {
    // Inside, a clip plane is a face too (the cap): do not leap past one.
    let ccount = u32(u_material.clip_count.x);
    for (var ci = 0u; ci < ccount; ci = ci + 1u) {
      let cp = u_material.clip_planes[ci];
      leap = min(leap, abs(dot(wp, cp.xyz) + cp.w));
    }
  }` : ""}
  return leap;
}`;
  }

  samplingWGSL(s: number): string {
    const P = `lsf${s}`;
    return /* wgsl */ `
fn ${P}_tex(wp : vec3<f32>) -> vec3<f32> {
  return (u_material.${P}_p2t * vec4<f32>(transform_point_${P}(wp), 1.0)).xyz;
}
fn ${P}_gp(wp : vec3<f32>) -> vec3<f32> { return ${P}_tex(wp) * u_material.${P}_dims.xyz - vec3<f32>(0.5); }
// The surface function (negative inside). Outside the grid: outside the surface.
fn ${P}_surf(wp : vec3<f32>) -> f32 {
  let t = ${P}_tex(wp);
  if (any(t < vec3<f32>(0.0)) || any(t > vec3<f32>(1.0))) { return 1.0e3; }
  return textureSampleLevel(t_lsd${s}, s_lin, t, 0.0).r;
}
// At a texture coordinate, clamped to the grid edge — for gradient taps (the padded edge is background).
fn ${P}_surft(t : vec3<f32>) -> f32 {
  return textureSampleLevel(t_lsd${s}, s_lin, clamp(t, vec3<f32>(0.0), vec3<f32>(1.0)), 0.0).r;
}
// A gradient taken along the GRID axes (per voxel) to a world direction. Normals are differenced over
// one voxel per axis: on an anisotropic grid (5 mm slices) a tap a fraction of a slice apart reads the
// slope of one trilinear cell, which jumps at every slice plane — bands across the surface, one per
// slice. A one-voxel span averages that jump out. (On an isotropic grid this is what it always was.)
fn ${P}_gridToWorld(g : vec3<f32>) -> vec3<f32> {
  let m = u_material.${P}_p2t;
  let p3 = mat3x3<f32>(m[0].xyz, m[1].xyz, m[2].xyz);
  return transpose(p3) * (u_material.${P}_dims.xyz * g);
}
fn ${P}_pal(l : i32) -> vec4<f32> { return textureLoad(t_lsp${s}, vec2<i32>(clamp(l, 0, 255), 0), 0); }

// Up to four segments near a point and their shares (label 0 = empty slot).
struct LsfShares${s} { l : array<i32, 4>, w : array<f32, 4> };
fn ${P}_add(sh : ptr<function, LsfShares${s}>, l : i32, a : f32) {
  for (var k = 0; k < 4; k = k + 1) {
    if ((*sh).l[k] == l || (*sh).l[k] == 0) { (*sh).l[k] = l; (*sh).w[k] = (*sh).w[k] + a; return; }
  }
}
// The shares of the segments at a grid position: each of the 8 voxels around it gives its trilinear
// weight to its own segment and, near a wall, part of it to the other segment, in proportion of the
// shares baked there. Labels are never interpolated, so there is always a definite segment at a point.
fn ${P}_shares(gp : vec3<f32>) -> LsfShares${s} {
  var sh : LsfShares${s};
  for (var k = 0; k < 4; k = k + 1) { sh.l[k] = 0; sh.w[k] = 0.0; }
  let dimsI = vec3<i32>(u_material.${P}_dims.xyz);
  let base = floor(gp);
  let f = gp - base;
  var total = 0.0;
  for (var c = 0; c < 8; c = c + 1) {
    let o = vec3<i32>(c & 1, (c >> 1u) & 1, c >> 2u);
    let v = clamp(vec3<i32>(base) + o, vec3<i32>(0), dimsI - vec3<i32>(1));
    let e = textureLoad(t_lsl${s}, v, 0);
    let own = i32(e.r + 0.5);
    if (own == 0) { continue; }
    let aw = mix(vec3<f32>(1.0) - f, f, vec3<f32>(o));
    let w = max(aw.x * aw.y * aw.z, 1.0e-4);
    total = total + w;
    let other = i32(e.g + 0.5);
    if (other == 0) { ${P}_add(&sh, own, w); }
    else { ${P}_add(&sh, own, w * e.b); ${P}_add(&sh, other, w * (1.0 - e.b)); }
  }
  if (total > 0.0) { for (var k = 0; k < 4; k = k + 1) { sh.w[k] = sh.w[k] / total; } }
  return sh;
}
fn ${P}_shareOf(sh : LsfShares${s}, l : i32) -> f32 {
  var r = 0.0;
  for (var k = 0; k < 4; k = k + 1) { if (l > 0 && sh.l[k] == l) { r = sh.w[k]; } }
  return r;
}
// The segment with the largest share, not counting one (0 if none).
fn ${P}_largest(sh : LsfShares${s}, excl : i32) -> i32 {
  var l = 0;
  var w = -1.0;
  for (var k = 0; k < 4; k = k + 1) {
    if (sh.l[k] > 0 && sh.l[k] != excl && sh.w[k] > w) { l = sh.l[k]; w = sh.w[k]; }
  }
  return l;
}
// The segment at a point; in a block with no wall it is that of the nearest voxel (one texel read).
fn ${P}_label(wp : vec3<f32>) -> i32 {
  let gp = ${P}_gp(wp);
  let nv = clamp(vec3<i32>(floor(gp + vec3<f32>(0.5))), vec3<i32>(0), vec3<i32>(u_material.${P}_dims.xyz) - vec3<i32>(1));
  if (textureLoad(t_lsb${s}, nv / ${LABEL_SURFACE_BLOCK}, 0).r == 0u) { return i32(textureLoad(t_lsl${s}, nv, 0).r + 0.5); }
  return ${P}_largest(${P}_shares(gp), 0);
}
fn ${P}_diffG(gp : vec3<f32>, la : i32, lb : i32) -> f32 {
  let sh = ${P}_shares(gp);
  return ${P}_shareOf(sh, la) - ${P}_shareOf(sh, lb);
}
fn ${P}_diff(wp : vec3<f32>, la : i32, lb : i32) -> f32 { return ${P}_diffG(${P}_gp(wp), la, lb); }
fn ${P}_over(acc : vec4<f32>, c : vec4<f32>) -> vec4<f32> { return acc + (1.0 - acc.a) * c; }
// Lit exactly as SegmentField lights its surfaces, so the two renderers differ only in geometry and colour.
fn ${P}_lit(col : vec3<f32>, nIn : vec3<f32>, rd : vec3<f32>, a : f32) -> vec4<f32> {
  var n = nIn;
  if (dot(n, -rd) < 0.0) { n = -n; }
  let ka = u_material.${P}_shade.x; let kd = u_material.${P}_shade.y;
  let ks = u_material.${P}_shade.z; let shn = u_material.${P}_shade.w;
  let ldn = max(dot(-rd, n), 0.0);
  let refl = normalize(2.0 * ldn * n + rd);
  let rdv = max(dot(refl, -rd), 0.0);
  var lit = col * ka + col * (kd * ldn) + vec3<f32>(ks * pow(rdv, max(shn, 1.0)));
  lit = srgb2physical(clamp(lit, vec3<f32>(0.0), vec3<f32>(1.0)));
  return vec4<f32>(lit * a, a);
}
// The colour of a point of the outer surface: its own segment's, turning to the neighbour's across
// about seamPx pixels at the seam (the share difference changes by about one per voxel), weighted by
// the two opacities so a nearly transparent neighbour hardly tints an opaque segment's edge.
fn ${P}_faceColor(wc : vec3<f32>, l : i32, sh : LsfShares${s}) -> vec3<f32> {
  let pc = ${P}_pal(l);
  var col = pc.rgb;
  let nb = ${P}_largest(sh, l);
  if (nb > 0) {
    let diff = ${P}_shareOf(sh, l) - ${P}_shareOf(sh, nb);
    let seam = u_material.${P}_opts.w;
    var wgt = select(0.0, 1.0, diff >= 0.0);
    if (seam > 0.0) {
      let pxVox = distance(u_cam.eye.xyz, wc) / max(u_cam.size.z, 1.0e-6) / max(u_material.${P}_dims.w, 1.0e-6);
      wgt = clamp(0.5 + 0.5 * diff / max(pxVox * seam, 1.0e-3), 0.0, 1.0);
    }
    let nc = ${P}_pal(nb);
    let nw = (1.0 - wgt) * nc.a;
    col = mix(col, nc.rgb, nw / max(wgt * pc.a + nw, 1.0e-6));
  }
  return col;
}
// A face of the outer surface at wc, of segment l — or, given a normal (a clip cap), a face with that normal.
fn ${P}_surfaceFace(wc : vec3<f32>, rd : vec3<f32>, l : i32, nGiven : vec3<f32>) -> vec4<f32> {
  if (l <= 0) { return vec4<f32>(0.0); }
  let a = ${P}_pal(l).a * u_material.${P}_opts.x;
  if (a <= 0.0) { return vec4<f32>(0.0); }
  var n = nGiven;
  if (dot(n, n) < 0.25) {
    // ± half a voxel along each grid axis (one voxel in all; not more: a structure may be one voxel thick).
    let t = ${P}_tex(wc);
    let hd = vec3<f32>(0.5) / u_material.${P}_dims.xyz;
    let gi = vec3<f32>(
      ${P}_surft(t + vec3<f32>(hd.x, 0.0, 0.0)) - ${P}_surft(t - vec3<f32>(hd.x, 0.0, 0.0)),
      ${P}_surft(t + vec3<f32>(0.0, hd.y, 0.0)) - ${P}_surft(t - vec3<f32>(0.0, hd.y, 0.0)),
      ${P}_surft(t + vec3<f32>(0.0, 0.0, hd.z)) - ${P}_surft(t - vec3<f32>(0.0, 0.0, hd.z)));
    let g = ${P}_gridToWorld(gi);
    n = select(-rd, normalize(g), length(g) > 1.0e-6);
  }
  return ${P}_lit(${P}_faceColor(wc, l, ${P}_shares(${P}_gp(wc))), n, rd, a);
}
// The wall where the ray passes from segment la (at pa) into lb (at pb): where their shares are
// equal. Two faces: la's (the segment the ray leaves), then lb's.
fn ${P}_wall(pa : vec3<f32>, pb : vec3<f32>, la : i32, lb : i32, rd : vec3<f32>) -> vec4<f32> {
  let ca = ${P}_pal(la);
  let cb = ${P}_pal(lb);
  let aA = ca.a * u_material.${P}_opts.x;
  let aB = cb.a * u_material.${P}_opts.x;
  let omitA = u_material.${P}_opts.z < 0.5 && aA < 0.999 && aB >= 0.999;
  if ((aA <= 0.0 || omitA) && aB <= 0.0) { return vec4<f32>(0.0); }
  // Bisect on the share difference (positive at pa, negative at pb), then interpolate the last bracket.
  var a = 0.0;
  var b = 1.0;
  var da = 1.0e-4;
  var db = -1.0e-4;
  for (var i = 0; i < 8; i = i + 1) {
    // i = 0, 1: the two ends; then the bisection.
    let m = select(0.5 * (a + b), f32(i), i < 2);
    let dm = ${P}_diff(mix(pa, pb, m), la, lb);
    if (i == 0) { da = max(dm, 1.0e-4); } else if (i == 1) { db = min(dm, -1.0e-4); }
    else if (dm > 0.0) { a = m; da = dm; } else { b = m; db = dm; }
  }
  let pw = mix(pa, pb, a + (b - a) * clamp(da / max(da - db, 1.0e-6), 0.0, 1.0));
  // The normal: the gradient of the share difference, from four points at the vertices of a tetrahedron
  // 0.7 voxel out along each grid axis.
  let gpw = ${P}_gp(pw);
  var tet = array<vec3<f32>, 4>(vec3<f32>(1.0, -1.0, -1.0), vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(-1.0, 1.0, -1.0), vec3<f32>(1.0, 1.0, 1.0));
  var gg = vec3<f32>(0.0);
  for (var v = 0; v < 4; v = v + 1) { gg = gg + tet[v] * ${P}_diffG(gpw + 0.7 * tet[v], lb, la); }
  let g = ${P}_gridToWorld(gg);
  let n = select(-rd, normalize(g), length(g) > 1.0e-6);
  var acc = vec4<f32>(0.0);
  if (aA > 0.0 && !omitA) { acc = ${P}_over(acc, ${P}_lit(ca.rgb, n, rd, aA)); }
  if (aB > 0.0) { acc = ${P}_over(acc, ${P}_lit(cb.rgb, n, rd, aB)); }
  return acc;
}
// The outer surface between pa and pb, which are on opposite sides of it: bisect, then interpolate
// the last bracket.
fn ${P}_cross(pa : vec3<f32>, pb : vec3<f32>, sa0 : f32, sb0 : f32) -> vec3<f32> {
  let inA = sa0 < 0.0;
  var a = 0.0;
  var b = 1.0;
  var sa = sa0;
  var sb = sb0;
  for (var i = 0; i < 6; i = i + 1) {
    let m = 0.5 * (a + b);
    let sm = ${P}_surf(mix(pa, pb, m));
    if ((sm < 0.0) == inA) { a = m; sa = sm; } else { b = m; sb = sm; }
  }
  let den = sa - sb;
  let fr = select(0.5, clamp(sa / den, 0.0, 1.0), abs(den) > 1.0e-9);
  return mix(pa, pb, a + (b - a) * fr);
}
// What a sample's stretch of ray crosses, in ray order: outer faces (kind 1: at p0, of segment l0),
// walls (kind 2: from p0 in l0 to p1 in l1) and clip caps (kind 3: at p0, of l0, normal p1). Collected first and shaded in ONE loop, so the
// shading code is in the shader once — inlined at several call sites it was large enough to slow
// every step of the march, not just the ones that hit something.
struct LsfEvents${s} { n : i32, kind : array<i32, 4>, p0 : array<vec3<f32>, 4>, p1 : array<vec3<f32>, 4>, l0 : array<i32, 4>, l1 : array<i32, 4> };
fn ${P}_push(ev : ptr<function, LsfEvents${s}>, kind : i32, p0 : vec3<f32>, p1 : vec3<f32>, l0 : i32, l1 : i32) {
  let i = (*ev).n;
  if (i < 4) { (*ev).kind[i] = kind; (*ev).p0[i] = p0; (*ev).p1[i] = p1; (*ev).l0[i] = l0; (*ev).l1[i] = l1; (*ev).n = i + 1; }
}
// The events on the stretch pa -> pb, which crosses the outer surface at most once.
fn ${P}_events(pa : vec3<f32>, pb : vec3<f32>, sa : f32, sb : f32, ev : ptr<function, LsfEvents${s}>) {
  let inA = sa < 0.0;
  let inB = sb < 0.0;
  if (!inA && !inB) { return; }
  let walls = u_material.${P}_opts.y > 0.5;
  var la = 0;
  var lb = 0;
  if (walls && inA) { la = ${P}_label(pa); }
  if (walls && inB) { lb = ${P}_label(pb); }
  if (inA != inB) {
    let wc = ${P}_cross(pa, pb, sa, sb);
    let lc = ${P}_label(wc);
    if (inB) {
      // Into the surface, then perhaps through a wall before pb.
      ${P}_push(ev, 1, wc, wc, lc, 0);
      if (walls && lc > 0 && lb > 0 && lb != lc) { ${P}_push(ev, 2, wc, pb, lc, lb); }
    } else if (walls && la > 0 && lc > 0 && la != lc) {
      // Through a wall, then out of the segment the ray is in.
      ${P}_push(ev, 2, pa, wc, la, lc);
      ${P}_push(ev, 1, wc, wc, lc, 0);
    } else {
      ${P}_push(ev, 1, wc, wc, select(lc, la, la > 0), 0);
    }
    return;
  }
  // Inside at both ends: a wall if the segment changed — or two, if a segment thinner than the step
  // lies between (the middle is in another segment).
  if (!walls || la == 0 || lb == 0) { return; }
  if (la != lb) { ${P}_push(ev, 2, pa, pb, la, lb); return; }
  let pm = 0.5 * (pa + pb);
  let lm = ${P}_label(pm);
  if (lm != 0 && lm != la) { ${P}_push(ev, 2, pa, pm, la, lm); ${P}_push(ev, 2, pm, pb, lm, la); }
}
fn sample_field_${P}(wp : vec3<f32>, rd : vec3<f32>, ds : f32) -> vec4<f32> {
  if (u_material.${P}_opts.x <= 0.0) { return vec4<f32>(0.0); }
  var L = max(ds, 1.0e-4);
  var back = wp - rd * L;
  var cap = vec3<f32>(0.0);${this.clippable ? `
  // The stretch may start on the cut-away side of a clip plane (wp is on the kept side, or this would
  // not be called): start it at the plane, and if the plane is inside a segment, that is a face (cap).
  let ccount = u32(u_material.clip_count.x);
  var fc = -1.0;
  for (var ci = 0u; ci < ccount; ci = ci + 1u) {
    let cp = u_material.clip_planes[ci];
    let db = dot(back, cp.xyz) + cp.w;
    if (db < 0.0) {
      let f = -db / max(dot(wp, cp.xyz) + cp.w - db, 1.0e-9);
      if (f > fc) { fc = f; cap = -cp.xyz; }
    }
  }
  if (fc >= 0.0) { let f = min(fc, 1.0); back = mix(back, wp, f); L = max(L * (1.0 - f), 1.0e-4); }` : ""}
  let s1 = ${P}_surf(wp);
  let s0 = ${P}_surf(back);
  var pts = array<vec3<f32>, 3>(back, wp, wp);
  var ss = array<f32, 3>(s0, s1, s1);
  var stretches = 1;
  if (s0 >= 0.0 && s1 >= 0.0) {
    // Outside at both ends. A structure thinner than the step can still lie between, but only if the
    // two distances to the surface add up to less than the stretch; then look at three points inside it.
    stretches = 0;
    if (s0 + s1 < 1.5 * L) {
      for (var k = 1; k <= 3; k = k + 1) {
        let pk = back + rd * (L * f32(k) * 0.25);
        let sk = ${P}_surf(pk);
        if (sk < 0.0) { pts[1] = pk; ss[1] = sk; stretches = 2; break; }
      }
    }
    if (stretches == 0) { return vec4<f32>(0.0); }
  }
  var ev : LsfEvents${s};
  ev.n = 0;${this.clippable ? `
  if (dot(cap, cap) > 0.25 && s0 < 0.0) { ${P}_push(&ev, 3, back, cap, ${P}_label(back), 0); }` : ""}
  for (var j = 0; j < stretches; j = j + 1) { ${P}_events(pts[j], pts[j + 1], ss[j], ss[j + 1], &ev); }
  var acc = vec4<f32>(0.0);
  for (var i = 0; i < ev.n; i = i + 1) {
    var c = vec4<f32>(0.0);
    if (ev.kind[i] == 2) { c = ${P}_wall(ev.p0[i], ev.p1[i], ev.l0[i], ev.l1[i], rd); }
    else { c = ${P}_surfaceFace(ev.p0[i], rd, ev.l0[i], select(vec3<f32>(0.0), ev.p1[i], ev.kind[i] == 3)); }
    acc = ${P}_over(acc, c);
  }
  return acc;
}`;
  }

  fillUniforms(out: Float32Array, off: number) {
    out.set(this.p2t, off);
    const d = this.baker.dims;
    out[off + 16] = d[0]; out[off + 17] = d[1]; out[off + 18] = d[2]; out[off + 19] = this.minSp;
    out[off + 20] = this.opacity; out[off + 21] = this.walls ? 1 : 0; out[off + 22] = this.bothFaces ? 1 : 0; out[off + 23] = this.seamPx;
    out[off + 24] = this.shade[0]; out[off + 25] = this.shade[1]; out[off + 26] = this.shade[2]; out[off + 27] = this.shade[3];
    out[off + 28] = this.baker.skipMarginMm(); out[off + 29] = this.maxSp; out[off + 30] = LABEL_SURFACE_BLOCK; out[off + 31] = this.minSp;
    out[off + 32] = this.box[0][0]; out[off + 33] = this.box[0][1]; out[off + 34] = this.box[0][2];
    out[off + 36] = this.box[1][0]; out[off + 37] = this.box[1][1]; out[off + 38] = this.box[1][2];
  }

  bindEntries(_s: number, base: number): GPUBindGroupEntry[] {
    return [
      { binding: base, resource: this.baker.surfaceTexture().createView() },
      { binding: base + 1, resource: this.baker.sharesTexture().createView() },
      { binding: base + 2, resource: this.baker.blockTexture().createView() },
      { binding: base + 3, resource: this.baker.paletteTexture().createView() },
    ];
  }
}
