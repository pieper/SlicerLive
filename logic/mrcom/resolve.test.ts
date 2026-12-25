// T1: reference resolution — the half of MRCOM that turns a 60 KB bundle back into a volume.
//
// The fixture is the validated 4x3x5 synthetic series, so the geometry these tests assert against
// is the one harness/dicom.browser.test.ts pins independently.
import { assert, assertEquals } from "../../mrson/assert.ts";
import dcmjs from "../../render/vendor/dcmjs/dcmjs.es.js";
import type { MrsonNode } from "../../render/mrson.ts";
import { sha256Name } from "../bytes.ts";
import { groupSeries, parseInstances, reconstructSeries } from "../readers/dicom-series.ts";
import { makeDicomSeries, type SyntheticSeries } from "../readers/synthetic-dicom.ts";
import { setDcmjs } from "../dicom/dcmjs.ts";
import type { MrcomManifest } from "./format.ts";
import { resolveBundleBulk } from "./resolve.ts";
import {
  clearInstanceSources,
  type InstanceSource,
  registerInstanceSource,
} from "./resolvers.ts";
import { voxelDigest, type VoxelArray } from "./voxels.ts";

setDcmjs(dcmjs as never);
// deno-lint-ignore no-explicit-any
const d = dcmjs as any;

/** The series, and the digest/geometry a correct reconstruction of it produces. */
async function fixture(options: Record<string, unknown> = {}) {
  const series = makeDicomSeries(d, { uid: "1.2.826.0.1.3680043.8.498.66001", ...options });
  const parsed = await parseInstances(series.buffers, d);
  const volume = reconstructSeries(groupSeries(parsed)[0].instances);
  return { series, volume, digest: await voxelDigest(volume.data as VoxelArray) };
}

/** A manifest and scene naming that series, as a reference-mode bundle would. */
function sceneFor(series: SyntheticSeries, digest: string, recorded = true) {
  const dicom = {
    kind: "dicom-series" as const,
    nodeId: "img1",
    studyInstanceUID: series.studyInstanceUID,
    seriesInstanceUID: series.seriesInstanceUID,
    instances: series.sopInstanceUIDs,
    recon: {
      reader: "mrcom/dicom-series/1",
      dims: series.dims,
      ijkToRAS: series.ijkToRAS,
      ...(recorded ? { voxelDigest: digest } : {}),
    },
    retrieve: [{ scheme: "test" }],
  };
  const nodes: Record<string, MrsonNode> = {
    img1: {
      id: "img1",
      type: "image",
      name: "CT",
      dims: series.dims,
      ijkToRAS: series.ijkToRAS,
      // the author's chunk hashes, which this machine will NOT reproduce
      zarr: {
        shape: [5, 3, 4],
        chunks: [5, 3, 4],
        chunkGrid: [1, 1, 1],
        dtype: "<i2",
        chunkHashes: { "0.0.0": "sha256-" + "a".repeat(64) },
      },
      dicom,
      refs: {},
    } as unknown as MrsonNode,
  };
  const manifest = {
    mrcom: 1,
    mode: "reference",
    scene: { length: 1, encoding: "none", digest: "0".repeat(64), nodes: 1 },
    bulk: { required: [], sources: [dicom] },
  } as unknown as MrcomManifest;
  return { nodes, manifest };
}

Deno.test("resolve: a referenced series comes back as the author's voxels, re-chunked honestly", async () => {
  const { series, volume, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);

  const result = await resolveBundleBulk(manifest, nodes, null, {
    fetchInstances: () => Promise.resolve(series.buffers),
  });

  assertEquals(result.ok, true, result.sources.flatMap((s) => s.problems).join(" | "));
  assertEquals(result.sources.length, 1);
  assertEquals(result.sources[0].via, "supplied");
  assertEquals(result.sources[0].instances, 5);
  assertEquals(result.sources[0].missing, []);
  assertEquals(result.sources[0].dims, series.dims);
  assertEquals(result.sources[0].voxelDigest, digest);

  // The node now points at chunks produced HERE, not at the author's hashes.
  const patched = result.nodes.img1 as unknown as { zarr: { chunkHashes: Record<string, string> } };
  const hashes = Object.values(patched.zarr.chunkHashes);
  assert(hashes.length > 0, "the descriptor was rewritten");
  assertEquals(
    hashes.includes("sha256-" + "a".repeat(64)),
    false,
    "the author's placeholder hash must be gone - a hash has to name the bytes it is on",
  );
  // ... and every one of them really does name its bytes.
  for (const hash of hashes) {
    const bytes = result.blobs.get(hash);
    assert(bytes, `blob ${hash} was produced`);
    assertEquals(await sha256Name(bytes!), hash, "the chunk hash names the chunk");
  }
  assertEquals(result.sources[0].chunks, result.blobs.size);
  // The input scene is untouched.
  assertEquals(
    ((nodes.img1 as unknown as { zarr: { chunkHashes: Record<string, string> } }).zarr
      .chunkHashes)["0.0.0"],
    "sha256-" + "a".repeat(64),
  );
  void volume;
});

Deno.test("resolve: the blobs reach the sink, so the renderer can fetch them by hash", async () => {
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);
  const sink = new Map<string, Uint8Array>();
  const result = await resolveBundleBulk(manifest, nodes, {
    add: (blobs) => {
      for (const [h, b] of blobs) sink.set(h, b);
    },
  }, { fetchInstances: () => Promise.resolve(series.buffers) });
  assertEquals(sink.size, result.blobs.size);
  assert(sink.size > 0, "something was produced");
});

Deno.test("resolve: different pixels are refused, and the scene is left alone", async () => {
  // The archive re-encoded the series, or served the wrong one. voxelDigest is what catches it;
  // dims and ijkToRAS would both still match.
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);
  const tampered = makeDicomSeries(d, {
    uid: series.seriesInstanceUID,
    studyInstanceUID: series.studyInstanceUID,
    voxel: (k, p) => k * 1000 + p - 1023, // one off, everywhere
  });

  const strict = await resolveBundleBulk(manifest, nodes, null, {
    fetchInstances: () => Promise.resolve(tampered.buffers),
  });
  assertEquals(strict.ok, false);
  const problem = strict.sources[0].problems.join(" ");
  assert(problem.includes("voxelDigest"), problem);
  assert(problem.includes("not the ones the scene was authored over"), problem);
  assertEquals(strict.sources[0].chunks, undefined, "nothing was re-chunked");
  assertEquals(
    (strict.nodes.img1 as unknown as { zarr: { chunkHashes: Record<string, string> } }).zarr
      .chunkHashes["0.0.0"],
    "sha256-" + "a".repeat(64),
    "strict leaves the node as it was rather than showing different pixels",
  );

  // Opt in to the degraded view and the scene is patched, with the problem still reported.
  const loose = await resolveBundleBulk(manifest, nodes, null, {
    strict: false,
    fetchInstances: () => Promise.resolve(tampered.buffers),
  });
  assertEquals(loose.ok, false, "still not ok - the caller asked to proceed, not to be told it passed");
  assert(loose.sources[0].chunks! > 0, "but the voxels were made available");
});

Deno.test("resolve: a bundle with no voxelDigest resolves and says it could not be checked", async () => {
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest, false);
  const result = await resolveBundleBulk(manifest, nodes, null, {
    fetchInstances: () => Promise.resolve(series.buffers),
  });
  assert(result.sources[0].chunks! > 0, "it still resolves");
  assert(
    result.sources[0].problems.join(" ").includes("no voxelDigest"),
    result.sources[0].problems.join(" | "),
  );
});

Deno.test("resolve: missing instances are named, not silently dropped", async () => {
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);
  const result = await resolveBundleBulk(manifest, nodes, null, {
    // the archive has lost two slices
    fetchInstances: () => Promise.resolve([series.buffers[0], null, series.buffers[2], null, series.buffers[4]]),
  });
  assertEquals(result.sources[0].instances, 3);
  assertEquals(result.sources[0].missing, [series.sopInstanceUIDs[1], series.sopInstanceUIDs[3]]);
  assert(
    result.sources[0].problems.some((p) => p.includes("2 of 5 instances were not found")),
    result.sources[0].problems.join(" | "),
  );
  assertEquals(result.ok, false);
});

Deno.test("resolve: hints are tried in order, and a dead one falls through to the next", async () => {
  // This is the property a bundle's durability rests on: a bucket layout moves, the UID does not.
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);
  (manifest.bulk!.sources![0] as { retrieve: unknown[] }).retrieve = [
    { scheme: "stale-bucket" },
    { scheme: "by-uid" },
  ];
  const tried: string[] = [];
  clearInstanceSources();
  const source = (scheme: string, answer: () => (ArrayBuffer | null)[]): InstanceSource => ({
    scheme,
    canResolve: () => {
      tried.push(`${scheme}:canResolve`);
      return true;
    },
    fetchInstances: () => {
      tried.push(`${scheme}:fetch`);
      return Promise.resolve(answer());
    },
  });
  registerInstanceSource(source("stale-bucket", () => series.buffers.map(() => null))); // 404s
  registerInstanceSource(source("by-uid", () => series.buffers));

  const result = await resolveBundleBulk(manifest, nodes, null, {});
  assertEquals(tried, [
    "stale-bucket:canResolve",
    "stale-bucket:fetch",
    "by-uid:canResolve",
    "by-uid:fetch",
  ]);
  assertEquals(result.sources[0].via, "by-uid");
  assertEquals(result.ok, true, result.sources[0].problems.join(" | "));
  clearInstanceSources();
});

Deno.test("resolve: a source that declines is skipped without failing the bundle", async () => {
  // A credentialed source with no credential must DECLINE, not throw: that is what lets the next
  // hint be tried at all.
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);
  (manifest.bulk!.sources![0] as { retrieve: unknown[] }).retrieve = [
    { scheme: "needs-credential" },
    { scheme: "open" },
  ];
  clearInstanceSources();
  registerInstanceSource({
    scheme: "needs-credential",
    canResolve: (_s, hint, ctx) => !!ctx.credentials && !!hint,
    fetchInstances: () => Promise.reject(new Error("must not be called")),
  });
  registerInstanceSource({
    scheme: "open",
    canResolve: () => true,
    fetchInstances: () => Promise.resolve(series.buffers),
  });
  const result = await resolveBundleBulk(manifest, nodes, null, {});
  assertEquals(result.sources[0].via, "open");
  assertEquals(result.ok, true);
  clearInstanceSources();
});

Deno.test("resolve: when nothing can produce the bytes, every attempt is named", async () => {
  const { series, digest } = await fixture();
  const { nodes, manifest } = sceneFor(series, digest);
  (manifest.bulk!.sources![0] as { retrieve: unknown[] }).retrieve = [
    { scheme: "nowhere" },
    { scheme: "unregistered" },
  ];
  clearInstanceSources();
  registerInstanceSource({
    scheme: "nowhere",
    canResolve: () => true,
    fetchInstances: () => Promise.reject(new Error("connection refused")),
  });
  const result = await resolveBundleBulk(manifest, nodes, null, {});
  assertEquals(result.ok, false);
  const problem = result.sources[0].problems.join(" ");
  assert(problem.includes("connection refused"), problem);
  assert(problem.includes("unregistered: no source registered"), problem);
  clearInstanceSources();
});
