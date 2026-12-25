// Turning a reference-mode bundle back into a renderable scene.
//
// A referenced image's voxels are not in the bundle. They are in an archive, named by
// SOPInstanceUID, and they have to be fetched, reconstructed, CHECKED, and put where the renderer
// looks for bulk. Three mechanisms were considered (docs/MRCOM-PLAN.md section 3.8); this is the
// one chosen:
//
//   A pre-pass that re-reconstructs, re-chunks, and REWRITES the node's zarr descriptor with
//   honest hashes - hashes of the bytes actually produced here.
//
// The rejected alternative was a blob-fetch shim answering the author's hashes with freshly
// reconstructed bytes. It is a smaller diff and it poisons content addressing: the hash would no
// longer name the bytes, and the session blob cache, dedup, branch() and commits.ts all rest on it
// doing so. A wrong-hash blob surfaces a week later in a different subsystem.
//
// So the renderer sees an ordinary mrson scene and needs no changes at all. What it costs is that
// reference mode is RENDER-lossless, not BYTE-lossless: the voxels are provably the author's (the
// voxelDigest says so), and the chunk hashes differ from theirs. Embed mode is the byte-lossless
// one.

import type { MrsonNode } from "../../render/mrson.ts";
import { volumeToZarr } from "../ingest.ts";
import {
  type DicomInstance,
  groupSeries,
  parseInstances,
  reconstructSeries,
} from "../readers/dicom-series.ts";
import { getDcmjs } from "../dicom/dcmjs.ts";
import { type DicomSourceRef, dicomSources, type MrcomManifest, type RetrieveHint } from "./format.ts";
import { instanceSourceFor, type ResolveCtx } from "./resolvers.ts";
import { checkGeometry, voxelDigest, type VoxelArray } from "./voxels.ts";

/** Somewhere to put the chunks this produces, so the renderer can fetch them by hash. */
export interface BlobSink {
  add(blobs: Map<string, Uint8Array>): void;
}

export interface ResolveOpts extends Partial<ResolveCtx> {
  /** Default true: a geometry or digest mismatch FAILS rather than rendering different pixels. */
  strict?: boolean;
  /**
   * Bypass the registry entirely and supply the bytes. Tests use it, and so does a caller that
   * already holds the instances.
   */
  fetchInstances?: (source: DicomSourceRef) => Promise<(ArrayBuffer | null)[]>;
  /** Only resolve these node ids. Default: every DICOM source the manifest names. */
  nodeIds?: string[];
}

/** What one source resolved to. */
export interface ResolvedSource {
  nodeId?: string;
  seriesInstanceUID?: string;
  /** How the bytes were obtained: a hint scheme, or "supplied" for ResolveOpts.fetchInstances. */
  via: string;
  instances: number;
  /** Instances the source could not produce. */
  missing: string[];
  dims?: [number, number, number];
  voxelDigest?: string;
  /** Chunk hashes written onto the node, which are NOT the author's (see the header). */
  chunks?: number;
  problems: string[];
}

export interface ResolveResult {
  /** The scene, with every resolved node's `zarr` rewritten. A copy; the input is untouched. */
  nodes: Record<string, MrsonNode>;
  sources: ResolvedSource[];
  /** The chunks produced, by hash. Also handed to the sink when one was given. */
  blobs: Map<string, Uint8Array>;
  /** True when every source the manifest named resolved and verified. */
  ok: boolean;
}

/** Try each hint in recorded order - fast path first, durable path second. */
async function fetchViaRegistry(
  source: DicomSourceRef,
  ctx: ResolveCtx,
): Promise<{ bytes: (ArrayBuffer | null)[]; via: string; attempts: string[] }> {
  const attempts: string[] = [];
  for (const hint of (source.retrieve ?? []) as RetrieveHint[]) {
    const scheme = String(hint?.scheme ?? "");
    const impl = instanceSourceFor(scheme);
    if (!impl) {
      attempts.push(`${scheme}: no source registered`);
      continue;
    }
    let usable = false;
    try {
      usable = await impl.canResolve(source, hint, ctx);
    } catch (error) {
      attempts.push(`${scheme}: canResolve threw (${(error as Error).message})`);
      continue;
    }
    if (!usable) {
      attempts.push(`${scheme}: declined`);
      continue;
    }
    try {
      const bytes = await impl.fetchInstances(source, hint, ctx);
      if (bytes.some((b) => b)) return { bytes, via: scheme, attempts };
      attempts.push(`${scheme}: returned nothing`);
    } catch (error) {
      attempts.push(`${scheme}: ${(error as Error).message}`);
    }
  }
  return { bytes: source.instances.map(() => null), via: "", attempts };
}

/**
 * Resolve a bundle's referenced bulk into the scene.
 *
 * @param manifest the bundle's manifest, which names the sources
 * @param nodes the bundle's scene nodes
 * @param store where to put the chunks produced; may be null
 * @param options see ResolveOpts
 * @returns the patched scene, what each source did, and the chunks
 */
export async function resolveBundleBulk(
  manifest: MrcomManifest,
  nodes: Record<string, MrsonNode>,
  store: BlobSink | null,
  options: ResolveOpts = {},
): Promise<ResolveResult> {
  const strict = options.strict !== false;
  const ctx: ResolveCtx = {
    fetch: options.fetch ?? globalThis.fetch,
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.mcpCall ? { mcpCall: options.mcpCall } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const dcmjs = await getDcmjs();
  const out: Record<string, MrsonNode> = { ...nodes };
  const blobs = new Map<string, Uint8Array>();
  const sources: ResolvedSource[] = [];

  const wanted = dicomSources(manifest).filter((source) =>
    source.kind === "dicom-series" &&
    (!options.nodeIds || (source.nodeId && options.nodeIds.includes(source.nodeId)))
  );

  for (const source of wanted) {
    const report: ResolvedSource = {
      ...(source.nodeId ? { nodeId: source.nodeId } : {}),
      ...(source.seriesInstanceUID ? { seriesInstanceUID: source.seriesInstanceUID } : {}),
      via: "",
      instances: 0,
      missing: [],
      problems: [],
    };
    sources.push(report);

    // ---- the bytes --------------------------------------------------------------------------
    let bytes: (ArrayBuffer | null)[];
    if (options.fetchInstances) {
      bytes = await options.fetchInstances(source);
      report.via = "supplied";
    } else {
      const got = await fetchViaRegistry(source, ctx);
      bytes = got.bytes;
      report.via = got.via;
      if (!got.via) {
        report.problems.push(
          `no source could produce the instances; tried ${
            got.attempts.length ? got.attempts.join("; ") : "nothing (the bundle records no retrieve hints)"
          }`,
        );
      }
    }
    report.missing = source.instances.filter((_uid, i) => !bytes[i]);
    const present = bytes.filter((b): b is ArrayBuffer => !!b);
    report.instances = present.length;
    if (!present.length) continue;
    if (report.missing.length) {
      report.problems.push(
        `${report.missing.length} of ${source.instances.length} instances were not found`,
      );
    }

    // ---- the reconstruction -------------------------------------------------------------------
    let parsed: DicomInstance[];
    try {
      parsed = await parseInstances(present, dcmjs as never);
    } catch (error) {
      report.problems.push(`the instances could not be parsed: ${(error as Error).message}`);
      continue;
    }
    if (!parsed.length) {
      report.problems.push("none of the fetched instances carry image pixels");
      continue;
    }
    // groupSeries splits on orientation, which is what reconstructSeries assumes was already done.
    const group = groupSeries(parsed).sort((a, b) => b.instances.length - a.instances.length)[0];
    const volume = reconstructSeries(group.instances);
    const digest = await voxelDigest(volume.data as VoxelArray);
    report.dims = volume.dims;
    report.voxelDigest = digest;

    // ---- is it the author's volume? -----------------------------------------------------------
    const check = checkGeometry(source.recon ?? {}, {
      dims: volume.dims,
      ijkToRAS: volume.ijkToRAS,
      voxelDigest: digest,
    });
    if (!check.ok) {
      report.problems.push(...check.problems);
      if (strict) continue; // do not patch the scene with pixels that are not the author's
    }
    if (!source.recon?.voxelDigest) {
      report.problems.push(
        "the bundle records no voxelDigest, so the pixels could not be verified (written by a " +
          "producer older than the check, or by one that did not compute it)",
      );
    }

    // ---- re-chunk, and rewrite the descriptor with honest hashes --------------------------------
    const { desc, blobs: chunks } = await volumeToZarr(volume.data, volume.dims, volume.dtype);
    for (const [hash, bytesOf] of chunks) blobs.set(hash, bytesOf);
    report.chunks = chunks.size;

    const nodeId = source.nodeId;
    if (nodeId && out[nodeId]) {
      out[nodeId] = {
        ...out[nodeId],
        zarr: desc,
        dims: volume.dims,
        ijkToRAS: volume.ijkToRAS,
      } as MrsonNode;
    } else if (nodeId) {
      report.problems.push(`the scene has no node ${nodeId} to patch`);
    }
    ctx.onProgress?.({
      ...(nodeId ? { nodeId } : {}),
      msg: `resolved ${volume.dims.join("x")} from ${present.length} instance(s)`,
      frac: 1,
    });
  }

  store?.add(blobs);
  return {
    nodes: out,
    sources,
    blobs,
    ok: sources.every((s) => s.problems.length === 0) && sources.length === wanted.length,
  };
}
