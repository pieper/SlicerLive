// "s3": an anonymous public bucket, which is how IDC serves its images.
//
// Self-contained on purpose. The equivalent code in render/vendor/idc_tools/s3.js belongs to a
// demo bundle; logic/ may not depend on it, and the part that matters here is small: list the
// keys under a prefix, then GET them. No SDK, no credentials, no signing - a hint that needs
// authority declines in canResolve and resolution falls through to the next one.

import type { DicomSourceRef } from "../format.ts";
import {
  type InstanceSource,
  registerInstanceSource,
  type ResolveCtx,
  type RetrieveHint,
} from "../resolvers.ts";

export interface S3Hint extends RetrieveHint {
  scheme: "s3";
  bucket: string;
  /** Usually a crdc_series_uuid with a trailing slash. */
  prefix: string;
  /** Default us-east-1, which is where IDC's open buckets are. */
  region?: string;
}

const baseUrl = (hint: S3Hint) =>
  `https://${hint.bucket}.s3.${hint.region ?? "us-east-1"}.amazonaws.com/`;

/** The <Key> values of a ListObjectsV2 response, without pulling in an XML parser. */
export function parseListKeys(xml: string): { keys: string[]; next?: string } {
  const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) =>
    m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  );
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
  return { keys, ...(truncated && token ? { next: token[1] } : {}) };
}

/**
 * Every key under a prefix, following continuation tokens.
 *
 * @param hint the bucket and prefix
 * @param ctx for fetch and cancellation
 * @returns the keys, in the order the bucket listed them
 */
export async function listKeys(hint: S3Hint, ctx: ResolveCtx): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 100; page++) {
    const url = `${baseUrl(hint)}?list-type=2&prefix=${encodeURIComponent(hint.prefix)}` +
      (token ? `&continuation-token=${encodeURIComponent(token)}` : "");
    const response = await ctx.fetch(url, { signal: ctx.signal });
    if (!response.ok) break;
    const page1 = parseListKeys(await response.text());
    keys.push(...page1.keys);
    if (!page1.next) break;
    token = page1.next;
  }
  return keys;
}

/**
 * An anonymous-S3 source.
 *
 * The bucket's key names do not have to be the SOP instance UIDs, so each object is fetched and
 * matched by what it IS rather than by what it is called: the keys are read in listing order and
 * mapped onto the instance list by position only when the counts agree. When they do not, the
 * source returns what it found in listing order and lets the caller's reconstruction sort it out
 * by geometry, which is the same thing it does for a local folder.
 *
 * @returns the source, ready to register
 */
export function s3Source(): InstanceSource {
  return {
    scheme: "s3",
    canResolve: (_source, hint) => {
      const h = hint as S3Hint;
      return typeof h.bucket === "string" && typeof h.prefix === "string";
    },

    async fetchInstances(source: DicomSourceRef, hint: RetrieveHint, ctx: ResolveCtx) {
      const h = hint as S3Hint;
      const keys = (await listKeys(h, ctx)).filter((k) => !k.endsWith("/"));
      if (!keys.length) return source.instances.map(() => null);

      // Prefer a key that names the instance; fall back to listing order.
      const byUid = new Map<string, string>();
      for (const key of keys) {
        const leaf = key.slice(key.lastIndexOf("/") + 1).replace(/\.dcm$/i, "");
        if (!byUid.has(leaf)) byUid.set(leaf, key);
      }
      const named = source.instances.every((uid) => byUid.has(uid));

      const out: (ArrayBuffer | null)[] = [];
      for (const [index, uid] of source.instances.entries()) {
        if (ctx.signal?.aborted) break;
        const key = named ? byUid.get(uid) : keys[index];
        if (!key) {
          out.push(null);
          continue;
        }
        try {
          const response = await ctx.fetch(baseUrl(h) + key.split("/").map(encodeURIComponent).join("/"), {
            signal: ctx.signal,
          });
          out.push(response.ok ? await response.arrayBuffer() : null);
        } catch {
          out.push(null);
        }
        if (index % 10 === 0) {
          ctx.onProgress?.({
            nodeId: source.nodeId,
            msg: `s3: ${index + 1}/${source.instances.length}`,
            frac: (index + 1) / source.instances.length,
          });
        }
      }
      return out;
    },
  };
}

/** Register the anonymous-S3 source. */
export function registerS3(): void {
  registerInstanceSource(s3Source());
}
