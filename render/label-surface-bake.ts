// LabelSurfaceBaker — the textures LabelSurfaceField ray-casts: ONE surface for all shown segments of
// a labelmap, each segment with its own colour and opacity, and the walls between touching segments.
//
// This is a WebGPU port of the design in Slicer/Slicer#9570 (Andras Lasso, 2026-11, "per-segment
// opacity" for vtkSegmentationLabelmapSurfaceMapper), which itself grew out of this repo's JfaSdfBaker
// and Ron Kikinis's Albula "solid look". It lives NEXT TO JfaSdfBaker rather than replacing it, so the
// two can be compared side by side (algorithms/demos/segcompare.html). What differs from JfaSdfBaker:
//
//   - Seeds sit on the voxel FACE between an inside and an outside voxel (half a voxel from the centre),
//     not on the boundary voxel centres, so the flood is a true signed distance with its zero between
//     the voxels. (JfaSdfBaker seeds both boundary voxels' centres, so the distance is 0 on both sides
//     of the boundary and the zero level set is a one-voxel dead zone — why it takes its surface from a
//     blurred inside/outside mask instead.)
//   - The surface is the zero level set of the SMOOTHED distance, smoothed by "twicing" (2·G·f − G·G·f),
//     which cancels the inward shrink of a plain Gaussian to first order, so one-voxel sheets and
//     one-voxel gaps both survive at σ ≈ 1 voxel. The deepest voxel of a structure is kept inside even
//     where twicing is not enough. Gaps narrower than σ are filled first, as Slicer does.
//   - Colour and opacity are NOT baked. Each grid voxel records which segment it belongs to and, near a
//     wall between two segments, the other segment and its Gaussian-weighted SHARE; the shader finds the
//     segment at a point from those and looks colour and opacity up in a 256-entry palette texture. A
//     colour or opacity change is a 1 KB texture write; only showing or hiding a segment re-bakes.
//   - Thin segments keep their share where smoothing would hand them to the neighbour (one-voxel lines
//     and sheets painted into another segment stay visible as walls).
//   - A 4-voxel block map marks where walls can be, so rays inside a segment leap over the rest.
//
// Memory: 48 B per padded-grid voxel including the caller's r32uint master, a little under
// JfaSdfBaker's 52, so a grid sized for one fits the other. The flood's seeds and the raw shares are
// packed into one u32 each (a seed is a voxel face: its lower voxel and an axis, 10 bits per axis, so
// the padded grid is at most 1024 voxels on a side), the separable blur needs one scratch texture,
// and passes that run one after the other share textures (mask then segment, indicator then G·G·f).
//
// The outer-surface definition is switchable ("twicing" | "blur" | "mask") so the demo can isolate what
// the twicing buys: "mask" is JfaSdfBaker's band-limited inside/outside mask (0.5 level set), "blur" is
// the plain Gaussian of the distance that JfaSdfBaker used before that.

import { transpose4, type Vec3 } from "./mat4.ts";
import { gaussHalfKernel } from "./sdf-bake.ts";
import type { ProgressFn } from "./progress.ts";

export type OuterSurfaceMode = "twicing" | "blur" | "mask";

export interface LabelSurfaceBakeOpts {
  /** Smoothing σ in voxels of the LARGEST spacing (Slicer: σ = 1.7 × SmoothingFactor voxels). 0 = none. */
  sigmaVoxels: number;
  /** What the outer surface is the level set of (see the header). */
  outer: OuterSurfaceMode;
  /** Keep the deepest voxel of each structure inside when smoothing would remove it (Slicer's CombineFS). */
  keepDeepest: boolean;
  /** Fill gaps between shown voxels narrower than σ (Slicer's MaskFS) before computing the distance. */
  fillGaps: boolean;
  /** Keep thin segments' share at walls (Slicer's ThinSegmentFS). */
  thinRule: boolean;
  /** Spacing (mm, per grid axis) of the image this labelmap was resampled FROM, if it was. Slicer
   *  works on the original grid: σ is relative to ITS largest spacing and gaps of up to four of ITS
   *  voxels per axis are filled — on a 0.6 × 0.6 × 5 mm CT, 2.4 mm in-plane and none across slices.
   *  Resampled to a finer isotropic grid, the same rules in the new grid's voxels would smooth too
   *  little across slices and fill gaps too wide in-plane. Default: this grid's own spacing. */
  sourceSpacingMm?: Vec3;
}

export const DEFAULT_LABEL_SURFACE_BAKE: LabelSurfaceBakeOpts = {
  sigmaVoxels: 0.85, outer: "twicing", keepDeepest: true, fillGaps: true, thinRule: true,
};

/** Rays inside the surface leap over blocks of this many voxels (per axis) that hold no wall. */
export const LABEL_SURFACE_BLOCK = 4;

// U: shared by every pass.
const U_STRUCT = /* wgsl */ `
struct U {
  ijkToRAS : mat4x4<f32>,   // padded grid -> RAS (column-major)
  dims : vec4<u32>,          // padded grid dims; w = pad
  params : vec4<f32>,        // x = jump-flood step (voxels)
  origin : vec4<i32>,        // dispatch origin (always 0 here)
  ldims : vec4<u32>,         // label grid dims; w = flags (1 keep deepest, 2 thin rule)
  sigma : vec4<f32>,         // xyz = σ per axis (voxels), w = σ (mm)
  gap : vec4<f32>,           // xyz = widest gap filled per axis (voxels), w = outer mode (0 twicing, 1 blur, 2 mask, 3 sharp)
  spacing : vec4<f32>,       // xyz = spacing (mm), w = band (mm): distances are clamped to it
};`;
const U_BYTES = 176;

// The label of a shown segment at a padded-grid voxel (0 if none): the master labelmap is unpadded and
// a label is shown when its palette opacity is above 0.
const LABELS_WGSL = /* wgsl */ `
fn rawLabel(c : vec3<i32>) -> u32 {
  let lc = c - vec3<i32>(i32(u.dims.w));
  if (any(lc < vec3<i32>(0)) || any(lc >= vec3<i32>(u.ldims.xyz))) { return 0u; }
  return textureLoad(t_label, lc, 0).r;
}
fn shownLabel(c : vec3<i32>) -> u32 {
  let l = rawLabel(c);
  if (l == 0u || l > 255u) { return 0u; }
  return select(0u, l, textureLoad(t_pal, vec2<i32>(i32(l), 0), 0).a > 0.0);
}`;

const GRID_GUARD = /* wgsl */ `
  let c = vec3<i32>(gid);
  if (any(c >= vec3<i32>(u.dims.xyz))) { return; }`;

/** Padded grids larger than this per axis do not fit a packed seed (10 bits per axis). */
export const LABEL_SURFACE_MAX_DIM = 1024;

// A seed is a voxel face, packed in a u32: its lower voxel (10 bits per axis) and its axis (2 bits).
const SEED_PACK_WGSL = /* wgsl */ `
const NO_SEED = 0xffffffffu;
fn seedPack(lo : vec3<i32>, axis : i32) -> u32 {
  let l = vec3<u32>(max(lo, vec3<i32>(0)));
  return l.x | (l.y << 10u) | (l.z << 20u) | (u32(axis) << 30u);
}
// Grid position of a seed: half a voxel along its axis from its lower voxel.
fn seedPos(s : u32) -> vec3<f32> {
  var p = vec3<f32>(f32(s & 1023u), f32((s >> 10u) & 1023u), f32((s >> 20u) & 1023u));
  let a = min(s >> 30u, 2u);
  p[a] = p[a] + 0.5;
  return p;
}
// Squared distance (mm²) from grid voxel c to seed s.
fn seedDist2(c : vec3<i32>, s : u32) -> f32 {
  let d = (u.ijkToRAS * vec4<f32>(seedPos(s) - vec3<f32>(c), 0.0)).xyz;
  return dot(d, d);
}`;

// The raw shares of INTERFACE, packed in a u32 for THIN: own label, other label (8 bits each), own
// share (15 bits), near a wall (1 bit).
const SHARE_PACK_WGSL = /* wgsl */ `
fn sharePack(own : i32, other : i32, share : f32, near : bool) -> u32 {
  return u32(own) | (u32(other) << 8u) | (u32(round(clamp(share, 0.0, 1.0) * 32767.0)) << 16u) | select(0u, 0x80000000u, near);
}
fn shareUnpack(p : u32) -> vec4<f32> {
  return vec4<f32>(f32(p & 255u), f32((p >> 8u) & 255u), f32((p >> 16u) & 32767u) / 32767.0, f32(p >> 31u));
}`;

// Inside = a shown voxel, or a voxel of a gap between shown voxels along an axis that is at most
// gap[axis] voxels wide (smoothing would make it a crevice that is filled, but not entirely). At most 8.
const MASK_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_label : texture_3d<u32>;
@group(0) @binding(1) var t_pal : texture_2d<f32>;
@group(0) @binding(2) var t_out : texture_storage_3d<r32uint, write>;
@group(0) @binding(3) var<uniform> u : U;
${LABELS_WGSL}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  var inside = shownLabel(c) != 0u;
  for (var axis = 0; axis < 3; axis = axis + 1) {
    if (inside) { break; }
    let maxGap = i32(u.gap[axis] + 0.5);
    if (maxGap <= 0) { continue; }
    var e = vec3<i32>(0);
    e[axis] = 1;
    var plus = 0;
    var minus = 0;
    for (var i = 1; i <= 8; i = i + 1) {
      if (i > maxGap) { break; }
      if (plus == 0 && shownLabel(c + e * i) != 0u) { plus = i; }
      if (minus == 0 && shownLabel(c - e * i) != 0u) { minus = i; }
    }
    inside = plus > 0 && minus > 0 && plus + minus - 1 <= maxGap;
  }
  textureStore(t_out, c, vec4<u32>(select(0u, 1u, inside), 0u, 0u, 0u));
}`;

// Seeds on the voxel faces: a voxel next to one on the other side of the boundary seeds the nearest
// such face (half a voxel away). A one-voxel-thick structure has such faces on both sides; it takes
// one of them, as Slicer's SeedFS does.
const SEED_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_mask : texture_3d<u32>;
@group(0) @binding(1) var t_seed_out : texture_storage_3d<r32uint, write>;
@group(0) @binding(2) var<uniform> u : U;
${SEED_PACK_WGSL}
fn insideAt(c : vec3<i32>) -> bool {
  if (any(c < vec3<i32>(0)) || any(c >= vec3<i32>(u.dims.xyz))) { return false; }
  return textureLoad(t_mask, c, 0).r != 0u;
}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  let inside = insideAt(c);
  var best = 1.0e30;
  var seed = NO_SEED;
  for (var axis = 0; axis < 3; axis = axis + 1) {
    var e = vec3<i32>(0);
    e[axis] = 1;
    let fd = 0.5 * u.spacing[axis];
    let pd = insideAt(c + e) != inside;
    let md = insideAt(c - e) != inside;
    if (fd < best && (pd || md)) {
      best = fd;
      seed = seedPack(select(c - e, c, pd), axis);   // the face to +e is c's; the face to -e is (c - e)'s
    }
  }
  textureStore(t_seed_out, c, vec4<u32>(seed, 0u, 0u, 0u));
}`;

// Jump flood over packed face seeds: keep the nearest (in mm) of the seeds a step away.
const JFA_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_in : texture_3d<u32>;
@group(0) @binding(1) var t_out : texture_storage_3d<r32uint, write>;
@group(0) @binding(2) var<uniform> u : U;
${SEED_PACK_WGSL}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  let step = i32(u.params.x);
  let dmax = vec3<i32>(u.dims.xyz) - vec3<i32>(1);
  var best = textureLoad(t_in, c, 0).r;
  var bestD = select(1.0e30, seedDist2(c, best), best != NO_SEED);
  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        if (dx == 0 && dy == 0 && dz == 0) { continue; }
        let sd = textureLoad(t_in, clamp(c + vec3<i32>(dx, dy, dz) * step, vec3<i32>(0), dmax), 0).r;
        if (sd != NO_SEED) {
          let d = seedDist2(c, sd);
          if (d < bestD) { bestD = d; best = sd; }
        }
      }
    }
  }
  textureStore(t_out, c, vec4<u32>(best, 0u, 0u, 0u));
}`;

// Signed distance (mm, negative inside) to the nearest face seed, clamped to the band; and the 0/1
// inside indicator, which the "mask" outer surface blurs.
const FINAL_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_seed : texture_3d<u32>;
@group(0) @binding(1) var t_mask : texture_3d<u32>;
@group(0) @binding(2) var t_dist : texture_storage_3d<r32float, write>;
@group(0) @binding(3) var t_ind : texture_storage_3d<r32float, write>;
@group(0) @binding(4) var<uniform> u : U;
${SEED_PACK_WGSL}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  let s = textureLoad(t_seed, c, 0).r;
  let band = u.spacing.w;
  let d = select(band, min(sqrt(seedDist2(c, s)), band), s != NO_SEED);
  let inside = textureLoad(t_mask, c, 0).r != 0u;
  textureStore(t_dist, c, vec4<f32>(select(d, -d, inside), 0.0, 0.0, 0.0));
  textureStore(t_ind, c, vec4<f32>(select(0.0, 1.0, inside), 0.0, 0.0, 0.0));
}`;

// One axis of a separable Gaussian, r32float -> r32float.
const BLUR_WGSL = /* wgsl */ `
struct BU { dims : vec4<u32>, axis_r : vec4<u32>, w : array<vec4<f32>, 4> };
@group(0) @binding(0) var t_in : texture_3d<f32>;
@group(0) @binding(1) var t_out : texture_storage_3d<r32float, write>;
@group(0) @binding(2) var<uniform> b : BU;
fn wt(i : u32) -> f32 { return b.w[i >> 2u][i & 3u]; }
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let c = vec3<i32>(gid);
  if (any(c >= vec3<i32>(b.dims.xyz))) { return; }
  let dmax = vec3<i32>(b.dims.xyz) - vec3<i32>(1);
  var av = vec3<i32>(0);
  av[b.axis_r.x] = 1;
  var sum = wt(0u) * textureLoad(t_in, c, 0).r;
  let R = i32(b.axis_r.y);
  for (var i = 1; i <= R; i = i + 1) {
    sum = sum + wt(u32(i)) * (textureLoad(t_in, clamp(c + av * i, vec3<i32>(0), dmax), 0).r
                            + textureLoad(t_in, clamp(c - av * i, vec3<i32>(0), dmax), 0).r);
  }
  textureStore(t_out, c, vec4<f32>(sum, 0.0, 0.0, 0.0));
}`;
const BU_BYTES = 96;

// The render texture: .r = the surface function (zero on the surface, negative inside; by outer mode),
// .g = the sharp signed distance (mm), which the empty-space skip leaps on.
const COMBINE_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_dist : texture_3d<f32>;
@group(0) @binding(1) var t_g1 : texture_3d<f32>;
@group(0) @binding(2) var t_g2 : texture_3d<f32>;
@group(0) @binding(3) var t_out : texture_storage_3d<rgba16float, write>;
@group(0) @binding(4) var<uniform> u : U;
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  let d = textureLoad(t_dist, c, 0).r;
  let mode = u32(u.gap.w + 0.5);
  var s = d;
  if (mode == 0u) {
    // Twicing: G smooths away the staircase but moves curved surfaces inwards (σ²/2 × curvature) and
    // removes thin structures; 2·G·f − G·G·f cancels that to first order.
    s = 2.0 * textureLoad(t_g1, c, 0).r - textureLoad(t_g2, c, 0).r;
  } else if (mode == 1u) {
    s = textureLoad(t_g1, c, 0).r;
  } else if (mode == 2u) {
    // The blurred inside/outside mask, crossing one half on the surface. Scaled to about a distance in
    // mm (the mask's slope across the edge is about 1/(σ·sqrt(2π))) so normals and the bisection see a
    // field of the same size as the others; only its sign and direction are used.
    let minSp = min(u.spacing.x, min(u.spacing.y, u.spacing.z));
    s = (0.5 - textureLoad(t_g1, c, 0).r) * max(2.5 * u.sigma.w, 1.25 * minSp);
  }
  if (mode <= 1u && (u.ldims.w & 1u) != 0u && d < 0.0 && s > 0.5 * d) {
    // The deepest voxel of a structure (a local minimum of the distance) stays inside, so a structure
    // painted in one thick slice is not smoothed out of existence.
    let dmax = vec3<i32>(u.dims.xyz) - vec3<i32>(1);
    var deepest = true;
    for (var dz = -1; dz <= 1; dz = dz + 1) {
      for (var dy = -1; dy <= 1; dy = dy + 1) {
        for (var dx = -1; dx <= 1; dx = dx + 1) {
          if (deepest) {
            let n = clamp(c + vec3<i32>(dx, dy, dz), vec3<i32>(0), dmax);
            deepest = textureLoad(t_dist, n, 0).r >= d - 1.0e-3;
          }
        }
      }
    }
    if (deepest) { s = 0.5 * d; }
  }
  textureStore(t_out, c, vec4<f32>(s, d, 0.0, 0.0));
}`;

// The segment of each grid voxel: the shown label there, or the nearest shown one within two voxels
// (the surface is not exactly where the labels end: smoothing moves it and fills narrow gaps). Past
// that — σ of a thick-slice source grid can move the surface further than two voxels of a finer
// resample — the label next to the voxel's nearest boundary face, which the flood already found: a
// point of the surface with no segment would draw nothing, and the ray would see through it.
const SEGMENT_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_label : texture_3d<u32>;
@group(0) @binding(1) var t_pal : texture_2d<f32>;
@group(0) @binding(2) var t_out : texture_storage_3d<r32uint, write>;
@group(0) @binding(3) var<uniform> u : U;
@group(0) @binding(4) var t_seed : texture_3d<u32>;
${LABELS_WGSL}
${SEED_PACK_WGSL}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  var l = shownLabel(c);
  if (l == 0u) {
    var nd = 1.0e30;
    for (var dz = -2; dz <= 2; dz = dz + 1) {
      for (var dy = -2; dy <= 2; dy = dy + 1) {
        for (var dx = -2; dx <= 2; dx = dx + 1) {
          let o = vec3<i32>(dx, dy, dz);
          let nl = shownLabel(c + o);
          if (nl != 0u) {
            let dd = length(vec3<f32>(o) * u.spacing.xyz);
            if (dd < nd) { nd = dd; l = nl; }
          }
        }
      }
    }
  }
  if (l == 0u) {
    let sd = textureLoad(t_seed, c, 0).r;
    if (sd != NO_SEED) {
      let lo = vec3<i32>(i32(sd & 1023u), i32((sd >> 10u) & 1023u), i32((sd >> 20u) & 1023u));
      var e = vec3<i32>(0);
      e[min(sd >> 30u, 2u)] = 1;
      l = shownLabel(lo);
      if (l == 0u) { l = shownLabel(lo + e); }
    }
  }
  textureStore(t_out, c, vec4<u32>(l, 0u, 0u, 0u));
}`;

// Near a wall (the voxel's 27-neighbourhood holds two different segments): the other segment with the
// largest Gaussian-weighted share around the voxel, and this voxel's own share against it. The wall is
// where two segments' shares, interpolated between the voxels, are equal — smooth, between the voxels.
// Output packed (sharePack): own label, other label, own share, near a wall.
const INTERFACE_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_seg : texture_3d<u32>;
@group(0) @binding(1) var t_out : texture_storage_3d<r32uint, write>;
@group(0) @binding(2) var<uniform> u : U;
${SHARE_PACK_WGSL}
fn segAt(c : vec3<i32>) -> i32 {
  return i32(textureLoad(t_seg, clamp(c, vec3<i32>(0), vec3<i32>(u.dims.xyz) - vec3<i32>(1)), 0).r);
}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  let own = segAt(c);
  var first = own;
  var near = false;
  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        let l = segAt(c + vec3<i32>(dx, dy, dz));
        if (l != 0) {
          if (first == 0) { first = l; } else if (l != first) { near = true; }
        }
      }
    }
  }
  if (!near || own == 0) {
    textureStore(t_out, c, vec4<u32>(sharePack(own, 0, 1.0, near), 0u, 0u, 0u));
    return;
  }
  var ownShare = 0.0;
  var ol = array<i32, 4>(0, 0, 0, 0);
  var os = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
  let sg = max(min(u.sigma.xyz, vec3<f32>(1.0)), vec3<f32>(1.0e-3));
  for (var dz = -2; dz <= 2; dz = dz + 1) {
    for (var dy = -2; dy <= 2; dy = dy + 1) {
      for (var dx = -2; dx <= 2; dx = dx + 1) {
        let o = vec3<i32>(dx, dy, dz);
        let l = segAt(c + o);
        if (l == 0) { continue; }
        let q = vec3<f32>(o) / sg;
        let w = exp(-0.5 * dot(q, q));
        if (l == own) { ownShare = ownShare + w; continue; }
        for (var k = 0; k < 4; k = k + 1) {
          if (ol[k] == l || ol[k] == 0) { ol[k] = l; os[k] = os[k] + w; break; }
        }
      }
    }
  }
  var other = 0;
  var oshare = -1.0;
  for (var k = 0; k < 4; k = k + 1) {
    if (ol[k] > 0 && os[k] > oshare) { other = ol[k]; oshare = os[k]; }
  }
  let share = ownShare / max(ownShare + max(oshare, 0.0), 1.0e-6);
  textureStore(t_out, c, vec4<u32>(sharePack(own, other, share, true), 0u, 0u, 0u));
}`;

// Thin parts of segments (one-voxel lines and sheets, single voxels) must not be handed to the
// neighbour by the share smoothing: a voxel truly of its segment that got the smaller share keeps
// 0.75 — unless a neighbour of the same segment has a much larger share, which means this voxel is a
// step of a staircase sticking out of a thick part (what the smoothing is for). Copies otherwise.
const THIN_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_label : texture_3d<u32>;
@group(0) @binding(1) var t_pal : texture_2d<f32>;
@group(0) @binding(2) var t_seg : texture_3d<u32>;
@group(0) @binding(3) var t_in : texture_3d<u32>;
@group(0) @binding(4) var t_out : texture_storage_3d<rgba16float, write>;
@group(0) @binding(5) var<uniform> u : U;
${LABELS_WGSL}
${SHARE_PACK_WGSL}
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {${GRID_GUARD}
  var v = shareUnpack(textureLoad(t_in, c, 0).r);
  if ((u.ldims.w & 2u) != 0u && v.a > 0.5 && v.b < 0.5) {
    let own = textureLoad(t_seg, c, 0).r;
    if (own != 0u && shownLabel(c) == own) {
      let dmax = vec3<i32>(u.dims.xyz) - vec3<i32>(1);
      var sticks = false;
      for (var dz = -1; dz <= 1; dz = dz + 1) {
        for (var dy = -1; dy <= 1; dy = dy + 1) {
          for (var dx = -1; dx <= 1; dx = dx + 1) {
            if (!sticks) {
              let n = clamp(c + vec3<i32>(dx, dy, dz), vec3<i32>(0), dmax);
              sticks = textureLoad(t_seg, n, 0).r == own && shareUnpack(textureLoad(t_in, n, 0).r).b >= v.b + 0.35;
            }
          }
        }
      }
      if (!sticks) { v.b = 0.75; }
    }
  }
  textureStore(t_out, c, v);
}`;

// Blocks that hold a voxel near a wall, in the block or one voxel around it. Dispatched over the blocks.
const BLOCK_WGSL = /* wgsl */ `${U_STRUCT}
@group(0) @binding(0) var t_if : texture_3d<f32>;
@group(0) @binding(1) var t_out : texture_storage_3d<r32uint, write>;
@group(0) @binding(2) var<uniform> u : U;
const BS = ${LABEL_SURFACE_BLOCK};
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let b = vec3<i32>(gid);
  let dimsI = vec3<i32>(u.dims.xyz);
  if (any(b >= (dimsI + vec3<i32>(BS - 1)) / BS)) { return; }
  let first = b * BS;
  var found = false;
  for (var dz = -1; dz <= BS; dz = dz + 1) {
    for (var dy = -1; dy <= BS; dy = dy + 1) {
      for (var dx = -1; dx <= BS; dx = dx + 1) {
        let v = first + vec3<i32>(dx, dy, dz);
        if (!found && all(v >= vec3<i32>(0)) && all(v < dimsI)) { found = textureLoad(t_if, v, 0).a > 0.5; }
      }
    }
  }
  textureStore(t_out, b, vec4<u32>(select(0u, 1u, found), 0u, 0u, 0u));
}`;

type PassName = "mask" | "seed" | "jfa" | "final" | "blur" | "combine" | "segment" | "interface" | "thin" | "block";

export class LabelSurfaceBaker {
  /** The PADDED grid every texture here lives on, and its voxel → RAS matrix (row-major). */
  readonly dims: Vec3;
  readonly ijkToRAS: number[];
  readonly pad: number;
  readonly labelDims: Vec3;
  readonly spacing: Vec3;
  private dev: GPUDevice;
  private opts: LabelSurfaceBakeOpts;
  private palette = new Uint8Array(256 * 4);
  private palTex: GPUTexture;
  private mask: GPUTexture;                 // inside/outside, then (after the distance) the segment of each voxel
  private seed: [GPUTexture, GPUTexture];   // the flood's ping-pong; seed[0] then holds the raw shares
  private dist: GPUTexture;
  private g1: GPUTexture;
  private g2: GPUTexture;                   // the indicator, then G·G·f
  private scratch: GPUTexture;
  private surf: GPUTexture;
  private ifB: GPUTexture;
  private block: GPUTexture;
  private blockDims: Vec3;
  private uni: GPUBuffer;
  private jfaUni: GPUBuffer[];
  private blurUni: GPUBuffer[];
  private steps: number[];
  private pipes: Record<PassName, GPUComputePipeline>;

  constructor(dev: GPUDevice, private labelTex: GPUTexture, labelDims: Vec3, labelIjkToRAS: number[],
              opts: Partial<LabelSurfaceBakeOpts> = {}, pad = 3) {
    this.dev = dev;
    this.opts = { ...DEFAULT_LABEL_SURFACE_BAKE, ...opts };
    this.pad = pad;
    this.labelDims = [labelDims[0], labelDims[1], labelDims[2]];
    this.dims = [labelDims[0] + 2 * pad, labelDims[1] + 2 * pad, labelDims[2] + 2 * pad];
    const m = labelIjkToRAS.slice();
    for (let r = 0; r < 3; r++) m[r * 4 + 3] -= pad * (m[r * 4] + m[r * 4 + 1] + m[r * 4 + 2]);
    this.ijkToRAS = m;
    const col = (c: number) => Math.hypot(m[c], m[4 + c], m[8 + c]);
    this.spacing = [col(0), col(1), col(2)];
    this.blockDims = this.dims.map((d) => Math.ceil(d / LABEL_SURFACE_BLOCK)) as Vec3;
    if (this.dims.some((d) => d > LABEL_SURFACE_MAX_DIM)) {
      throw new Error(`LabelSurfaceBaker: padded grid ${this.dims.join("×")} exceeds ${LABEL_SURFACE_MAX_DIM} voxels on a side`);
    }

    const S = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    const mk = (format: GPUTextureFormat, label: string, size: Vec3 = this.dims, extra = 0) =>
      dev.createTexture({ label, size: size as [number, number, number], dimension: "3d", format, usage: S | extra });
    this.mask = mk("r32uint", "lsb mask, then segment");
    this.seed = [mk("r32uint", "lsb seed 0, then raw shares"), mk("r32uint", "lsb seed 1")];
    this.dist = mk("r32float", "lsb distance");
    this.g1 = mk("r32float", "lsb G·f");
    this.g2 = mk("r32float", "lsb indicator, then G·G·f");
    this.scratch = mk("r32float", "lsb blur scratch");
    this.surf = mk("rgba16float", "lsb surface", this.dims, GPUTextureUsage.COPY_SRC);
    this.ifB = mk("rgba16float", "lsb shares", this.dims, GPUTextureUsage.COPY_SRC);
    this.block = mk("r32uint", "lsb wall blocks", this.blockDims);
    this.palTex = dev.createTexture({ label: "lsb palette", size: [256, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });

    const maxDim = Math.max(...this.dims);
    const steps: number[] = [];
    for (let s = 1 << Math.floor(Math.log2(maxDim - 1)); s >= 1; s >>= 1) steps.push(s);
    this.steps = [...steps, 2, 1];   // JFA+2, as JfaSdfBaker.refine()
    const ub = (size: number) => dev.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.uni = ub(U_BYTES);
    this.jfaUni = this.steps.map(() => ub(U_BYTES));
    this.blurUni = [ub(BU_BYTES), ub(BU_BYTES), ub(BU_BYTES)];
    const pipe = (code: string, label: string) => dev.createComputePipeline({ label, layout: "auto", compute: { module: dev.createShaderModule({ label, code }), entryPoint: "main" } });
    this.pipes = {
      mask: pipe(MASK_WGSL, "lsb mask"), seed: pipe(SEED_WGSL, "lsb seed"), jfa: pipe(JFA_WGSL, "lsb jfa"),
      final: pipe(FINAL_WGSL, "lsb final"), blur: pipe(BLUR_WGSL, "lsb blur"), combine: pipe(COMBINE_WGSL, "lsb combine"),
      segment: pipe(SEGMENT_WGSL, "lsb segment"), interface: pipe(INTERFACE_WGSL, "lsb interface"),
      thin: pipe(THIN_WGSL, "lsb thin"), block: pipe(BLOCK_WGSL, "lsb block"),
    };
  }

  /** GPU bytes per padded-grid voxel, counting the r32uint master the EditableSegmentation owns, as
   *  JfaSdfBaker.bytesPerVoxel() does (52), so the two compare directly. */
  static bytesPerVoxel(): number {
    return 4 /* mask, then segment */ + 2 * 4 /* packed seed ping-pong (seed 0 then raw shares) */
      + 4 * 4 /* distance, G·f, indicator then G·G·f, blur scratch */
      + 8 /* surface */ + 8 /* shares */ + 4 /* the master */;
  }

  options(): LabelSurfaceBakeOpts { return { ...this.opts }; }
  /** Takes effect on the next bake(). */
  setOptions(o: Partial<LabelSurfaceBakeOpts>) { this.opts = { ...this.opts, ...o }; }

  /** σ in mm (of the largest spacing — of the source image, if resampled — as Slicer's SmoothingFactor is). */
  sigmaMm(): number { return Math.max(0, this.opts.sigmaVoxels) * Math.max(...(this.opts.sourceSpacingMm ?? this.spacing)); }
  /** How far the rendered surface can be from the sharp one — the margin the empty-space skip keeps. */
  skipMarginMm(): number { return Math.max(...this.spacing) + 3.5 * this.sigmaMm(); }

  /** Palette entry (rgb 0..1, opacity 0..1). Returns true if the label was shown before and not now,
   *  or the other way round — that changes the surface and needs a bake(); a colour or an opacity
   *  change alone needs only flushPalette(). */
  setLabel(id: number, rgb: [number, number, number] | null, opacity: number | null): boolean {
    if (id < 1 || id > 255) return false;
    const o = id * 4, wasShown = this.palette[o + 3] > 0;
    if (rgb) for (let i = 0; i < 3; i++) this.palette[o + i] = Math.round(Math.max(0, Math.min(1, rgb[i])) * 255);
    if (opacity !== null) {
      // An opacity that rounds to 0 in 8 bits but was asked to be > 0 still shows (as the faintest).
      const a = Math.max(0, Math.min(1, opacity));
      this.palette[o + 3] = a > 0 ? Math.max(1, Math.round(a * 255)) : 0;
    }
    return wasShown !== (this.palette[o + 3] > 0);
  }
  labelOpacity(id: number): number { return this.palette[id * 4 + 3] / 255; }
  flushPalette() {
    this.dev.queue.writeTexture({ texture: this.palTex }, this.palette, { bytesPerRow: 256 * 4 }, [256, 1]);
  }

  surfaceTexture(): GPUTexture { return this.surf; }
  sharesTexture(): GPUTexture { return this.ifB; }
  blockTexture(): GPUTexture { return this.block; }
  paletteTexture(): GPUTexture { return this.palTex; }

  private writeU(buf: GPUBuffer, step: number, mode: number) {
    const ab = new ArrayBuffer(U_BYTES);
    const f = new Float32Array(ab), u = new Uint32Array(ab);
    f.set(transpose4(this.ijkToRAS), 0);
    u[16] = this.dims[0]; u[17] = this.dims[1]; u[18] = this.dims[2]; u[19] = this.pad;
    f[20] = step;
    // origin (24..27) stays 0
    u[28] = this.labelDims[0]; u[29] = this.labelDims[1]; u[30] = this.labelDims[2];
    u[31] = (this.opts.keepDeepest ? 1 : 0) | (this.opts.thinRule ? 2 : 0);
    const smm = this.sigmaMm();
    const src = this.opts.sourceSpacingMm ?? this.spacing;
    for (let a = 0; a < 3; a++) {
      f[32 + a] = smm / this.spacing[a];
      // Slicer's rule on the source grid (up to 4 of its voxels, no wider than σ), in this grid's voxels.
      const gapMm = Math.min(4, Math.floor(smm / src[a] + 1e-6)) * src[a];
      f[36 + a] = this.opts.fillGaps ? Math.min(8, Math.floor(gapMm / this.spacing[a] + 1e-6)) : 0;
      f[40 + a] = this.spacing[a];
    }
    f[35] = smm;
    f[39] = mode;
    f[43] = Math.min(400, 64 * Math.max(...this.spacing));   // band: < the 500 mm the skip treats as unknown
    this.dev.queue.writeBuffer(buf, 0, ab);
  }

  private pass(enc: GPUCommandEncoder, name: PassName, resources: (GPUTexture | GPUBuffer)[], groups: Vec3) {
    const pipe = this.pipes[name];
    const entries: GPUBindGroupEntry[] = resources.map((r, i) =>
      r instanceof GPUBuffer ? { binding: i, resource: { buffer: r } } : { binding: i, resource: r.createView() });
    const bg = this.dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries });
    const p = enc.beginComputePass({ label: `lsb ${name}` });
    p.setPipeline(pipe); p.setBindGroup(0, bg);
    p.dispatchWorkgroups(Math.ceil(groups[0] / 4), Math.ceil(groups[1] / 4), Math.ceil(groups[2] / 4));
    p.end();
  }

  /** Separable Gaussian at the current σ (per axis), src -> dst (x), dst -> scratch (y), scratch -> dst (z). */
  private blur(enc: GPUCommandEncoder, src: GPUTexture, dst: GPUTexture) {
    const chain: [GPUTexture, GPUTexture][] = [[src, dst], [dst, this.scratch], [this.scratch, dst]];
    chain.forEach(([a, b], axis) => this.pass(enc, "blur", [a, b, this.blurUni[axis]], this.dims));
  }

  private writeBlurUniforms() {
    const smm = this.sigmaMm();
    for (let axis = 0; axis < 3; axis++) {
      const { radius, w } = gaussHalfKernel(Math.max(smm / this.spacing[axis], 1e-3));
      const ab = new ArrayBuffer(BU_BYTES);
      const u = new Uint32Array(ab), f = new Float32Array(ab);
      u[0] = this.dims[0]; u[1] = this.dims[1]; u[2] = this.dims[2]; u[4] = axis; u[5] = radius;
      f.set(w, 8);
      this.dev.queue.writeBuffer(this.blurUni[axis], 0, ab);
    }
  }

  /** The whole pipeline: mask → face seeds → jump flood → distance → smoothing → surface →
   *  segments → shares → thin rule → wall blocks. Uploads the palette first. Resolves when the GPU
   *  has finished it.
   *
   *  With `onProgress` the four stages go to the queue as four submits, and each one reports as
   *  the GPU FINISHES it — progress of the work itself, not of its encoding, which is instant. The
   *  message names the stage now running; `frac` is the share of the passes already done. Without
   *  a listener it is one submit, as before. */
  bake(onProgress?: ProgressFn): Promise<void> {
    this.flushPalette();
    const smm = this.sigmaMm();
    const outer = this.opts.outer;
    const smoothed = smm > 0;
    const mode = outer === "mask" ? 2 : !smoothed ? 3 : outer === "blur" ? 1 : 0;
    this.writeU(this.uni, 0, mode);
    this.steps.forEach((s, i) => this.writeU(this.jfaUni[i], s, mode));
    if (smoothed) this.writeBlurUniforms();

    // Pass counts per stage, for the fractions: the jump flood dominates (log2 of the grid).
    const blurs = !smoothed ? 0 : outer === "twicing" ? 6 : 3;
    const stagePasses = [2, this.steps.length + 1, blurs + 1, 4];
    const total = stagePasses.reduce((a, b) => a + b, 0);
    const STAGES = ["finding segment boundaries", "measuring distances", smoothed ? "smoothing surfaces" : "shaping surfaces", "separating segments"];
    let enc = this.dev.createCommandEncoder({ label: "label surface bake" });
    let stage = 0, passesDone = 0;
    onProgress?.({ msg: STAGES[0], frac: 0 });
    const endStage = () => {
      if (!onProgress) return;
      this.dev.queue.submit([enc.finish()]);
      passesDone += stagePasses[stage++];
      const p = stage < STAGES.length ? { msg: STAGES[stage], frac: passesDone / total } : { msg: "surfaces ready", frac: 1 };
      this.dev.queue.onSubmittedWorkDone().then(() => onProgress(p));
      enc = this.dev.createCommandEncoder({ label: "label surface bake" });
    };

    const D = this.dims;
    this.pass(enc, "mask", [this.labelTex, this.palTex, this.mask, this.uni], D);
    this.pass(enc, "seed", [this.mask, this.seed[0], this.uni], D);
    endStage();
    let src = 0;
    this.steps.forEach((_, i) => {
      this.pass(enc, "jfa", [this.seed[src], this.seed[src ^ 1], this.jfaUni[i]], D);
      src ^= 1;
    });
    this.pass(enc, "final", [this.seed[src], this.mask, this.dist, this.g2, this.uni], D);   // g2 = the indicator
    endStage();
    let g1: GPUTexture = this.dist, g2: GPUTexture = this.dist;
    if (outer === "mask") {
      g1 = this.g2;
      if (smoothed) { this.blur(enc, this.g2, this.g1); g1 = this.g1; }
    } else if (smoothed) {
      this.blur(enc, this.dist, this.g1); g1 = this.g1;
      if (outer === "twicing") { this.blur(enc, this.g1, this.g2); g2 = this.g2; }
    }
    this.pass(enc, "combine", [this.dist, g1, g2, this.surf, this.uni], D);
    endStage();
    // The mask is done with: the segments go into it (reading the flood's nearest faces, seed[src]);
    // then the seeds are done with too, and the raw shares go into seed 0.
    this.pass(enc, "segment", [this.labelTex, this.palTex, this.mask, this.uni, this.seed[src]], D);
    this.pass(enc, "interface", [this.mask, this.seed[0], this.uni], D);
    this.pass(enc, "thin", [this.labelTex, this.palTex, this.mask, this.seed[0], this.ifB, this.uni], D);
    this.pass(enc, "block", [this.ifB, this.block, this.uni], this.blockDims);
    if (onProgress) endStage();
    else this.dev.queue.submit([enc.finish()]);
    return this.dev.queue.onSubmittedWorkDone();
  }

  /** Read the surface texture back: s = the surface function (negative inside), d = the sharp signed
   *  distance, both mm, x-fastest on the padded grid. For tests. */
  async readSurface(): Promise<{ s: Float32Array; d: Float32Array }> {
    const [dx, dy, dz] = this.dims;
    const bpr = Math.ceil((dx * 8) / 256) * 256, rowU16 = bpr / 2;
    const buf = this.dev.createBuffer({ size: bpr * dy * dz, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.dev.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: this.surf }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: dy }, [dx, dy, dz]);
    this.dev.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const h = new Uint16Array(buf.getMappedRange());
    const h2f = (x: number) => {
      const sg = x & 0x8000 ? -1 : 1, e = (x & 0x7c00) >> 10, fr = x & 0x3ff;
      if (e === 0) return sg * 2 ** -14 * (fr / 1024);
      if (e === 31) return fr ? NaN : sg * Infinity;
      return sg * 2 ** (e - 15) * (1 + fr / 1024);
    };
    const s = new Float32Array(dx * dy * dz), d = new Float32Array(dx * dy * dz);
    for (let z = 0; z < dz; z++) for (let y = 0; y < dy; y++) for (let x = 0; x < dx; x++) {
      const i = (z * dy + y) * dx + x, j = (z * dy + y) * rowU16 + x * 4;
      s[i] = h2f(h[j]); d[i] = h2f(h[j + 1]);
    }
    buf.unmap(); buf.destroy();
    return { s, d };
  }

  destroy() {
    for (const t of [this.mask, ...this.seed, this.dist, this.g1, this.g2, this.scratch, this.surf, this.ifB, this.block, this.palTex]) t.destroy();
    for (const b of [this.uni, ...this.jfaUni, ...this.blurUni]) b.destroy();
  }
}
