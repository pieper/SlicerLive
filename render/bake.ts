// ColorizeVolume RGBA bake — TS/WebGPU port of add_colorize_volume's density path.
// labelmap (r8uint 3D) + palette (256 x RGBA) -> rgba16float 3D texture via compute:
//   init: palette lookup -> (rgb, present*opacity)
//   3x separable Gaussian on the ALPHA channel only (RGB carried from center tap)
// The result is rendered by an RGBAVolumeField (see fields.ts). This is where a
// segmentation labelmap (e.g. nnLive's mask) becomes a cinematic colored volume.

import type { Vec3 } from "./mat4.ts";

const INIT_WGSL = /* wgsl */ `
struct U { dims : vec4<u32>, lo : vec4<u32> };   // lo = dispatch origin, so a paint stroke re-bakes only the box it touched
@group(0) @binding(0) var t_label : texture_3d<u32>;
@group(0) @binding(1) var t_out : texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var<uniform> u_pal : array<vec4<f32>, 256>;
@group(0) @binding(3) var<uniform> u : U;
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let g = gid + u.lo.xyz;
  if (any(g >= u.dims.xyz)) { return; }
  let label = textureLoad(t_label, vec3<i32>(g), 0).r;
  let pal = u_pal[label & 255u];
  let present = select(0.0, 1.0, label != 0u);
  textureStore(t_out, vec3<i32>(g), vec4<f32>(pal.rgb, present * pal.a));
}`;

const BLUR_WGSL = /* wgsl */ `
struct U { dims : vec4<u32>, axis_r : vec4<u32>, w : array<vec4<f32>, 4> };  // axis, radius; half-kernel weights
@group(0) @binding(0) var t_in : texture_3d<f32>;
@group(0) @binding(1) var t_out : texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var<uniform> u : U;
fn wt(i : u32) -> f32 { return u.w[i >> 2u][i & 3u]; }
@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (any(gid >= u.dims.xyz)) { return; }
  let c = vec3<i32>(gid);
  let dmax = vec3<i32>(u.dims.xyz) - vec3<i32>(1);
  var av = vec3<i32>(0);
  if (u.axis_r.x == 0u) { av = vec3<i32>(1,0,0); } else if (u.axis_r.x == 1u) { av = vec3<i32>(0,1,0); } else { av = vec3<i32>(0,0,1); }
  let center = textureLoad(t_in, c, 0);
  var asum = center.a * wt(0u);
  let R = i32(u.axis_r.y);
  for (var i = 1; i <= R; i = i + 1) {
    let o = av * i;
    let p1 = clamp(c + o, vec3<i32>(0), dmax);
    let p2 = clamp(c - o, vec3<i32>(0), dmax);
    asum = asum + wt(u32(i)) * (textureLoad(t_in, p1, 0).a + textureLoad(t_in, p2, 0).a);
  }
  textureStore(t_out, c, vec4<f32>(center.rgb, asum));
}`;

const BLUR_W_OFFSET = 32;                    // dims, axis_r, then the half-kernel
const BLUR_U_SIZE = BLUR_W_OFFSET + 64;

/** An inclusive voxel box, in IJK. */
export interface BakeRegion { lo: Vec3; hi: Vec3 }

function gaussHalfKernel(sigma: number): { radius: number; w: Float32Array } {
  const radius = Math.max(1, Math.min(15, Math.ceil(3 * sigma)));
  const raw = new Float32Array(radius + 1);
  let total = 0;
  for (let i = 0; i <= radius; i++) { raw[i] = Math.exp(-(i * i) / (2 * sigma * sigma)); total += (i === 0 ? 1 : 2) * raw[i]; }
  const w = new Float32Array(16); // array<vec4,4>
  for (let i = 0; i <= radius; i++) w[i] = raw[i] / total;
  return { radius, w };
}

/** Bake labelmap + palette -> rgba16float 3D texture (density mode). palette: 256*4 f32 (rgb + opacity). */
export function bakeColorizeRGBA(dev: GPUDevice, labelmap: Uint8Array, dims: Vec3, palette: Float32Array, sigmaVoxels = 1.5): GPUTexture {
  const [dx, dy, dz] = dims;
  const storageUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING;

  const labelTex = dev.createTexture({ size: dims as [number, number, number], dimension: "3d", format: "r8uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  dev.queue.writeTexture({ texture: labelTex }, labelmap, { bytesPerRow: dx, rowsPerImage: dy }, dims as [number, number, number]);
  const texA = dev.createTexture({ size: dims as [number, number, number], dimension: "3d", format: "rgba16float", usage: storageUsage });
  const texB = dev.createTexture({ size: dims as [number, number, number], dimension: "3d", format: "rgba16float", usage: storageUsage });

  const palBuf = dev.createBuffer({ size: 256 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const palData = new Float32Array(256 * 4);
  palData.set(palette.subarray(0, Math.min(palette.length, 256 * 4)));
  dev.queue.writeBuffer(palBuf, 0, palData);
  const dimsBuf = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  dev.queue.writeBuffer(dimsBuf, 0, new Uint32Array([dx, dy, dz, 0, 0, 0, 0, 0]));   // whole volume: origin 0

  const gx = Math.ceil(dx / 4), gy = Math.ceil(dy / 4), gz = Math.ceil(dz / 4);

  // init: label+palette -> texA
  const initPipe = dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code: INIT_WGSL }), entryPoint: "main" } });
  const initBind = dev.createBindGroup({ layout: initPipe.getBindGroupLayout(0), entries: [
    { binding: 0, resource: labelTex.createView() },
    { binding: 1, resource: texA.createView() },
    { binding: 2, resource: { buffer: palBuf } },
    { binding: 3, resource: { buffer: dimsBuf } },
  ] });
  const enc = dev.createCommandEncoder();
  { const p = enc.beginComputePass(); p.setPipeline(initPipe); p.setBindGroup(0, initBind); p.dispatchWorkgroups(gx, gy, gz); p.end(); }

  // sigma <= 0: crisp per-voxel labelmap (no alpha smoothing) — for the 2D slice overlay,
  // which must match Slicer's per-voxel labelmap fill (paired with a NEAREST sampler).
  if (sigmaVoxels <= 0) {
    dev.queue.submit([enc.finish()]);
    labelTex.destroy(); texB.destroy();
    return texA; // rgba16float 3D, crisp
  }

  // 3 separable Gaussian passes on alpha: X (A->B), Y (B->A), Z (A->B). Result in texB.
  const { radius, w } = gaussHalfKernel(sigmaVoxels);
  const blurPipe = dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code: BLUR_WGSL }), entryPoint: "main" } });
  const passes: Array<[GPUTexture, GPUTexture, number]> = [[texA, texB, 0], [texB, texA, 1], [texA, texB, 2]];
  for (const [src, dst, axis] of passes) {
    const ub = dev.createBuffer({ size: BLUR_U_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    dev.queue.writeBuffer(ub, 0, new Uint32Array([dx, dy, dz, 0, axis, radius, 0, 0]));
    dev.queue.writeBuffer(ub, BLUR_W_OFFSET, w);
    const b = dev.createBindGroup({ layout: blurPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: src.createView() },
      { binding: 1, resource: dst.createView() },
      { binding: 2, resource: { buffer: ub } },
    ] });
    const p = enc.beginComputePass(); p.setPipeline(blurPipe); p.setBindGroup(0, b); p.dispatchWorkgroups(gx, gy, gz); p.end();
  }
  dev.queue.submit([enc.finish()]);

  labelTex.destroy(); texA.destroy();
  return texB; // rgba16float 3D, ready for RGBAVolumeField
}

/** A reusable colorize baker: uploads a labelmap to the GPU ONCE and re-colorizes into caller-
 *  owned output textures on demand. Unlike bakeColorizeRGBA (which re-uploads the labelmap and
 *  allocates fresh textures every call), a display change (segment colour/visibility/opacity) only
 *  writes the 256-entry palette + dispatches compute into the SAME output textures — no re-transmit
 *  of the bulk labelmap, no re-allocation, so visibility toggles are cheap. The label texture,
 *  pipelines, uniform buffers, and blur scratch are all held resident and reused. */
export class ColorizeBaker {
  private labelTex: GPUTexture;
  private ownsLabel: boolean;                   // false when the label texture is owned externally (shared buffer)
  private scratch?: GPUTexture;                 // blur ping-pong (lazy; only when sigma > 0)
  private palBuf: GPUBuffer;
  private dimsBuf: GPUBuffer;
  private initPipe: GPUComputePipeline;
  private blurPipe: GPUComputePipeline;
  private g: [number, number, number];

  /** `label` is either a CPU labelmap (baker allocates + uploads its own r8uint texture, the classic
   *  path) OR an EXTERNAL r8uint 3D texture the baker only READS (the shared-buffer path used by
   *  `algorithms/EditableSegmentation` — a compute effect writes the label texture on-GPU and the baker
   *  re-colorizes from it, no CPU round-trip). An external texture must be `r8uint` with at least
   *  TEXTURE_BINDING usage; the baker never writes or destroys it. */
  constructor(private dev: GPUDevice, label: Uint8Array | GPUTexture, private dims: Vec3) {
    const [dx, dy, dz] = dims;
    if (label instanceof GPUTexture) {
      this.labelTex = label;
      this.ownsLabel = false;
    } else {
      this.labelTex = dev.createTexture({ size: dims as [number, number, number], dimension: "3d", format: "r8uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      dev.queue.writeTexture({ texture: this.labelTex }, label, { bytesPerRow: dx, rowsPerImage: dy }, dims as [number, number, number]);
      this.ownsLabel = true;
    }
    this.palBuf = dev.createBuffer({ size: 256 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.dimsBuf = dev.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    dev.queue.writeBuffer(this.dimsBuf, 0, new Uint32Array([dx, dy, dz, 0, 0, 0, 0, 0]));
    this.initPipe = dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code: INIT_WGSL }), entryPoint: "main" } });
    this.blurPipe = dev.createComputePipeline({ layout: "auto", compute: { module: dev.createShaderModule({ code: BLUR_WGSL }), entryPoint: "main" } });
    this.g = [Math.ceil(dx / 4), Math.ceil(dy / 4), Math.ceil(dz / 4)];
  }

  /** Re-upload an EDITED labelmap (same dims). Follow with bakeInto() to re-colorize into the caller's
   *  existing output textures — an in-place replace (no re-allocation, so a segmentation edit updates
   *  smoothly with no flash). */
  updateLabelmap(labelmap: Uint8Array) {
    if (!this.ownsLabel) throw new Error("ColorizeBaker.updateLabelmap: label texture is external (write it via the owner, e.g. a compute effect), then call bakeInto()");
    const [dx, dy] = this.dims;
    this.dev.queue.writeTexture({ texture: this.labelTex }, labelmap, { bytesPerRow: dx, rowsPerImage: dy }, this.dims as [number, number, number]);
  }

  /** Re-upload only the voxel box `lo..hi` (inclusive) of an edited labelmap. A brush stamp touches a
   *  few thousand voxels; re-uploading the whole labelmap for them is what made live paint wait for
   *  the mouse button. Rows of a sub-box are not contiguous in the source, so they are repacked into
   *  a tight staging buffer first - still orders of magnitude less traffic than the full volume. */
  updateRegion(labelmap: Uint8Array, lo: Vec3, hi: Vec3) {
    if (!this.ownsLabel) throw new Error("ColorizeBaker.updateRegion: label texture is external");
    const [dx, dy, dz] = this.dims;
    const x0 = Math.max(0, lo[0] | 0), y0 = Math.max(0, lo[1] | 0), z0 = Math.max(0, lo[2] | 0);
    const x1 = Math.min(dx - 1, hi[0] | 0), y1 = Math.min(dy - 1, hi[1] | 0), z1 = Math.min(dz - 1, hi[2] | 0);
    if (x1 < x0 || y1 < y0 || z1 < z0) return;
    const w = x1 - x0 + 1, h = y1 - y0 + 1, d = z1 - z0 + 1;
    if (w === dx && h === dy && d === dz) { this.updateLabelmap(labelmap); return; }
    const box = new Uint8Array(w * h * d);
    for (let k = 0; k < d; k++) {
      const srcZ = (z0 + k) * dx * dy, dstZ = k * w * h;
      for (let j = 0; j < h; j++) {
        const src = srcZ + (y0 + j) * dx + x0;
        box.set(labelmap.subarray(src, src + w), dstZ + j * w);
      }
    }
    this.dev.queue.writeTexture({ texture: this.labelTex, origin: [x0, y0, z0] }, box, { bytesPerRow: w, rowsPerImage: h }, [w, h, d]);
  }

  /** Allocate an output texture sized/typed for this baker's labelmap (caller owns it). */
  output(): GPUTexture {
    return this.dev.createTexture({ size: this.dims as [number, number, number], dimension: "3d", format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
  }

  /** (Re)colorize into `out` with `palette` (256*4 f32: rgb + presence*opacity) and Gaussian
   *  `sigmaVoxels` (0 = crisp, for the 2D slice overlay). In place — reuses everything resident.
   *
   *  `region` rewrites only that voxel box of `out`, leaving the rest as it stands — the live paint
   *  path, where a brush stamp must not cost a pass over the whole volume. It applies to the CRISP
   *  bake only, and is ignored when smoothing, because the separable blur ping-pongs THROUGH `out`:
   *  the X pass would leave X-only-blurred alpha in the halo ring that the final Z pass does not
   *  cover, and no choice of boxes avoids it with two textures (the box would have to grow by the
   *  kernel radius in z and shrink by it in y at the same time). A region-accurate smooth bake needs
   *  a third scratch volume, which is not worth 8 bytes per voxel here. */
  bakeInto(out: GPUTexture, palette: Float32Array, sigmaVoxels = 1.5, region?: BakeRegion) {
    const dev = this.dev, [dx, dy, dz] = this.dims;
    const palData = new Float32Array(256 * 4);
    palData.set(palette.subarray(0, Math.min(palette.length, 256 * 4)));
    dev.queue.writeBuffer(this.palBuf, 0, palData);
    const enc = dev.createCommandEncoder();
    const smooth = sigmaVoxels > 0;
    if (smooth && !this.scratch) this.scratch = this.output();
    const lo: [number, number, number] = [0, 0, 0];
    let g = this.g;
    if (region && !smooth) {
      const dims = [dx, dy, dz];
      const gg: [number, number, number] = [1, 1, 1];
      for (let a = 0; a < 3; a++) {
        const l = Math.max(0, Math.floor(region.lo[a])), h = Math.min(dims[a] - 1, Math.ceil(region.hi[a]));
        if (h < l) return;                                    // the box missed the volume entirely
        lo[a] = l;
        gg[a] = Math.ceil((h - l + 1) / 4);
      }
      g = gg;
    }
    dev.queue.writeBuffer(this.dimsBuf, 0, new Uint32Array([dx, dy, dz, 0, lo[0], lo[1], lo[2], 0]));
    const initDst = smooth ? this.scratch! : out;   // crisp result lands directly in out; smooth via scratch
    const initBind = dev.createBindGroup({ layout: this.initPipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: this.labelTex.createView() },
      { binding: 1, resource: initDst.createView() },
      { binding: 2, resource: { buffer: this.palBuf } },
      { binding: 3, resource: { buffer: this.dimsBuf } },
    ] });
    { const p = enc.beginComputePass(); p.setPipeline(this.initPipe); p.setBindGroup(0, initBind); p.dispatchWorkgroups(...g); p.end(); }
    if (smooth) {
      const s = this.scratch!;
      const { radius, w } = gaussHalfKernel(sigmaVoxels);
      // 3 separable passes, ending in `out`: X s->out, Y out->s, Z s->out.
      const passes: Array<[GPUTexture, GPUTexture, number]> = [[s, out, 0], [out, s, 1], [s, out, 2]];
      for (const [src, dst, axis] of passes) {
        const ub = dev.createBuffer({ size: BLUR_U_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        dev.queue.writeBuffer(ub, 0, new Uint32Array([dx, dy, dz, 0, axis, radius, 0, 0]));
        dev.queue.writeBuffer(ub, BLUR_W_OFFSET, w);
        const b = dev.createBindGroup({ layout: this.blurPipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: src.createView() },
          { binding: 1, resource: dst.createView() },
          { binding: 2, resource: { buffer: ub } },
        ] });
        const p = enc.beginComputePass(); p.setPipeline(this.blurPipe); p.setBindGroup(0, b); p.dispatchWorkgroups(...this.g); p.end();
      }
    }
    dev.queue.submit([enc.finish()]);
  }

  destroy() { if (this.ownsLabel) this.labelTex.destroy(); this.scratch?.destroy(); this.palBuf.destroy(); this.dimsBuf.destroy(); }
}

/** Bake a BINARY presence mask -> rgba16float whose .a is the Gaussian-smoothed presence
 *  (sigma in voxels), for a SegmentField. Reuses the colorize pipeline with a 1-entry
 *  palette (label 1 -> opacity 1); the rgb is unused (SegmentField supplies its own color).
 *  Slicer_wgpu's SegmentField default sigma is 1.5 voxels. */
export function bakeSegmentPresence(dev: GPUDevice, mask: Uint8Array, dims: Vec3, sigmaVoxels = 1.5): GPUTexture {
  const palette = new Float32Array(256 * 4);
  palette.set([1, 1, 1, 1], 4);   // label 1 -> present, opacity 1
  return bakeColorizeRGBA(dev, mask, dims, palette, sigmaVoxels);
}
