// @needs-net
// T1, network: the idc source against the real IDC API and the real public bucket. Runs only with
// SL_NET set (test/run.ts), so the default run stays offline.
//   SL_NET=1 deno test -A --no-check logic/mrcom/sources/idc.net.test.ts
import { assert, assertEquals } from "../../../mrson/assert.ts";
import type { DicomSourceRef } from "../format.ts";
import dcmjs from "../../../render/vendor/dcmjs/dcmjs.es.js";
import type { MrsonNode } from "../../../render/mrson.ts";
import { setDcmjs } from "../../dicom/dcmjs.ts";
import { groupSeries, parseInstances, reconstructSeries } from "../../readers/dicom-series.ts";
import type { MrcomManifest } from "../format.ts";
import { resolveBundleBulk } from "../resolve.ts";
import { clearInstanceSources } from "../resolvers.ts";
import { voxelDigest, type VoxelArray } from "../voxels.ts";
import { idcSource, locateSeries, registerIdc } from "./idc.ts";

// A two-instance CT series in the public RIDER Lung CT collection.
const SERIES = "1.3.6.1.4.1.14519.5.2.1.100110198554680893171223218497955310243";
const STUDY = "1.3.6.1.4.1.14519.5.2.1.104842386384624383061827442239082504237";

Deno.test({
  name: "idc (network): a real series is located by UID alone and its instances are DICOM",
  ignore: !Deno.env.get("SL_NET"),
  async fn() {
    const ctx = { fetch };
    const where = await locateSeries(SERIES, ctx);
    assert(where, "IDC no longer has the series this test names");
    assert(/^idc-/.test(where.bucket), where.bucket);
    // The instance UIDs are deliberately not the real ones: the source must still return the
    // series, in listing order, for the reconstruction to sort by geometry.
    const source: DicomSourceRef = {
      kind: "dicom-series", studyInstanceUID: STUDY, seriesInstanceUID: SERIES, instances: ["a", "b"],
    };
    const got = await idcSource().fetchInstances(source, { scheme: "idc", studyInstanceUID: STUDY }, ctx);
    assertEquals(got.length, 2);
    for (const buffer of got) {
      assert(buffer && buffer.byteLength > 132, "an instance came back empty");
      assertEquals(new TextDecoder().decode(new Uint8Array(buffer, 128, 4)), "DICM");
    }
  },
});

// MRCOM-PLAN task 19: a reference-mode scene over a public IDC study carries no voxels and no bucket
// name, only UIDs and an "idc" hint, and still reopens to the author's exact voxels.
Deno.test({
  name: "idc (network): a reference-mode scene over a real IDC series resolves to the recorded voxels",
  ignore: !Deno.env.get("SL_NET"),
  async fn() {
    setDcmjs(dcmjs as never);
    // The author's side: read the series once, and record what a correct reconstruction gives.
    const raw = await idcSource().fetchInstances(
      { kind: "dicom-series", seriesInstanceUID: SERIES, instances: ["a", "b"] },
      { scheme: "idc" },
      { fetch },
    );
    const parsed = await parseInstances(raw.filter((b): b is ArrayBuffer => !!b), dcmjs as never);
    const volume = reconstructSeries(groupSeries(parsed)[0].instances);
    const digest = await voxelDigest(volume.data as VoxelArray);
    const instances = parsed.map((p) => p.sopInstanceUID!).filter(Boolean);
    assertEquals(instances.length, 2);

    const dicom = {
      kind: "dicom-series" as const,
      nodeId: "img1",
      studyInstanceUID: STUDY,
      seriesInstanceUID: SERIES,
      instances,
      recon: { reader: "mrcom/dicom-series/1", dims: volume.dims, ijkToRAS: volume.ijkToRAS, voxelDigest: digest },
      retrieve: [{ scheme: "idc", studyInstanceUID: STUDY, seriesInstanceUID: SERIES }],
    };
    const nodes = {
      img1: { id: "img1", type: "image", name: "CT", dims: volume.dims, ijkToRAS: volume.ijkToRAS, dicom, refs: {} },
    } as unknown as Record<string, MrsonNode>;
    const manifest = {
      mrcom: 1,
      mode: "reference",
      scene: { length: 1, encoding: "none", digest: "0".repeat(64), nodes: 1 },
      bulk: { required: [], sources: [dicom] },
    } as unknown as MrcomManifest;

    // The reader's side: nothing but the registry and a fetch.
    clearInstanceSources();
    registerIdc();
    try {
      const result = await resolveBundleBulk(manifest, nodes, null, { fetch });
      assertEquals(result.ok, true, result.sources.flatMap((s) => s.problems).join(" | "));
      assertEquals(result.sources[0].via, "idc");
      assertEquals(result.sources[0].missing, []);
      assertEquals(result.sources[0].voxelDigest, digest);
      assert(result.blobs.size > 0, "the voxels were re-chunked into blobs");
    } finally {
      clearInstanceSources();
    }
  },
});
