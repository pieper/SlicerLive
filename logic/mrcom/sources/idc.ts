// "idc": a series in NCI's Imaging Data Commons, found by its SeriesInstanceUID alone.
//
// This is the durable hint. An "s3" hint names a bucket and a crdc_series_uuid, and both change:
// IDC re-versions a series under a new uuid and has moved collections between buckets. A
// SeriesInstanceUID does not change, so a bundle that carries this hint still opens after either.
// The cost is one round trip to the IDC API to ask where the series is NOW; the bytes then come
// from the public bucket exactly as the "s3" source fetches them, which is why this delegates to it
// rather than repeating it.
//
// No credentials: the API and the buckets are public. A reader with no egress supplies a fetch
// that throws, and the source answers with misses like any other.

import type { DicomSourceRef } from "../format.ts";
import { IDC_API_BASE, IdcClient, UID_RE } from "../../idc/sql.ts";
import {
  type InstanceSource,
  registerInstanceSource,
  type ResolveCtx,
  type RetrieveHint,
} from "../resolvers.ts";
import { type S3Hint, s3Source } from "./s3.ts";

export interface IdcHint extends RetrieveHint {
  scheme: "idc";
  studyInstanceUID?: string;
  /** Falls back to the source's own seriesInstanceUID when the hint omits it. */
  seriesInstanceUID?: string;
}

export interface IdcSourceOptions {
  /** The IDC API to ask. Default: the public v3 endpoint. */
  apiBase?: string;
}

const seriesOf = (source: DicomSourceRef, hint: RetrieveHint): string | undefined => {
  const uid = (hint as IdcHint).seriesInstanceUID ?? source.seriesInstanceUID;
  return typeof uid === "string" && UID_RE.test(uid) ? uid : undefined;
};

/**
 * Where IDC serves a series from today.
 *
 * @param seriesInstanceUID the series to look up
 * @param ctx for fetch
 * @param apiBase the IDC API endpoint
 * @returns the equivalent "s3" hint, or null when IDC does not have the series
 */
export async function locateSeries(
  seriesInstanceUID: string,
  ctx: ResolveCtx,
  apiBase: string = IDC_API_BASE,
): Promise<S3Hint | null> {
  const client = new IdcClient({ fetch: (input, init) => ctx.fetch(input, init), apiBase });
  const rows = await client.sql(
    "SELECT i.aws_bucket, i.crdc_series_uuid FROM index i WHERE i.SeriesInstanceUID = ?",
    [seriesInstanceUID],
  );
  const row = rows[0];
  if (!row || typeof row.aws_bucket !== "string" || typeof row.crdc_series_uuid !== "string") {
    return null;
  }
  return { scheme: "s3", bucket: row.aws_bucket, prefix: `${row.crdc_series_uuid}/` };
}

/**
 * An IDC source: SeriesInstanceUID to bucket through the IDC API, then the bytes from the bucket.
 *
 * @param options the API endpoint, for a mirror or a test
 * @returns the source, ready to register
 */
export function idcSource(options: IdcSourceOptions = {}): InstanceSource {
  const s3 = s3Source();
  return {
    scheme: "idc",
    canResolve: (source, hint) => seriesOf(source, hint) !== undefined,

    async fetchInstances(source: DicomSourceRef, hint: RetrieveHint, ctx: ResolveCtx) {
      const misses = () => source.instances.map(() => null);
      const uid = seriesOf(source, hint);
      if (!uid) return misses();
      let where: S3Hint | null;
      try {
        ctx.onProgress?.({ nodeId: source.nodeId, msg: "idc: locating the series" });
        where = await locateSeries(uid, ctx, options.apiBase);
      } catch {
        return misses(); // the API is down or unreachable: a miss, so the next hint gets its turn
      }
      if (!where) return misses();
      return s3.fetchInstances(source, where, ctx);
    },
  };
}

/** Register the IDC source. */
export function registerIdc(options: IdcSourceOptions = {}): void {
  registerInstanceSource(idcSource(options));
}
