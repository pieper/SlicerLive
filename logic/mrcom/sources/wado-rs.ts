// "wado-rs": DICOMweb retrieval, which also covers a local Orthanc or dcm4chee.
//
// WADO-RS returns an instance as multipart/related with one application/dicom part, so the part
// has to be unwrapped. A server that ignores the Accept header and returns the bare object is
// handled too, because several do.

import type { DicomSourceRef } from "../format.ts";
import {
  type InstanceSource,
  registerInstanceSource,
  type ResolveCtx,
  type RetrieveHint,
} from "../resolvers.ts";

const DICOM_PART = "application/dicom";

/** Find the boundary of a multipart/related body, from the Content-Type. */
function boundaryOf(contentType: string): string | null {
  const match = /boundary\s*=\s*"?([^";]+)"?/i.exec(contentType);
  return match ? match[1] : null;
}

const INDEX_OF = (haystack: Uint8Array, needle: Uint8Array, from = 0): number => {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};

/**
 * The first application/dicom part of a multipart/related body.
 *
 * Deliberately byte-level: a DICOM part is binary, so decoding the body as text to split it would
 * corrupt it. Only the headers are decoded, and only as latin1, which is byte-preserving.
 *
 * @param body the whole response body
 * @param boundary the boundary from the Content-Type
 * @returns the part's bytes, or null when there is no DICOM part
 */
export function firstDicomPart(body: Uint8Array, boundary: string): Uint8Array | null {
  const encoder = new TextEncoder();
  const marker = encoder.encode(`--${boundary}`);
  const blank = encoder.encode("\r\n\r\n");
  let at = INDEX_OF(body, marker);
  while (at >= 0) {
    const headerStart = at + marker.length;
    // "--" right after the boundary is the closing delimiter.
    if (body[headerStart] === 0x2d && body[headerStart + 1] === 0x2d) return null;
    const headerEnd = INDEX_OF(body, blank, headerStart);
    if (headerEnd < 0) return null;
    const headers = new TextDecoder("latin1").decode(body.subarray(headerStart, headerEnd));
    const next = INDEX_OF(body, marker, headerEnd + blank.length);
    const end = next < 0 ? body.length : next;
    if (headers.toLowerCase().includes(DICOM_PART)) {
      // The part ends with the CRLF that precedes the next boundary.
      let stop = end;
      if (body[stop - 1] === 0x0a && body[stop - 2] === 0x0d) stop -= 2;
      return body.subarray(headerEnd + blank.length, stop);
    }
    if (next < 0) return null;
    at = next;
  }
  return null;
}

export interface WadoRsHint extends RetrieveHint {
  scheme: "wado-rs";
  /** The DICOMweb root, e.g. https://server/dicom-web — or a full study/series URL. */
  url: string;
}

/**
 * A WADO-RS source.
 *
 * @returns the source, ready to register
 */
export function wadoRsSource(): InstanceSource {
  return {
    scheme: "wado-rs",
    canResolve: (source, hint) =>
      typeof (hint as WadoRsHint).url === "string" && source.instances.length > 0,

    async fetchInstances(source: DicomSourceRef, hint: RetrieveHint, ctx: ResolveCtx) {
      const base = String((hint as WadoRsHint).url).replace(/\/+$/, "");
      // A hint may give the root or the series itself; build the instance URL from whichever.
      const seriesUrl = /\/series\/[0-9.]+$/.test(base)
        ? base
        : `${base}/studies/${source.studyInstanceUID}/series/${source.seriesInstanceUID}`;
      const headers: Record<string, string> = {
        Accept: `multipart/related; type="${DICOM_PART}"`,
        ...(await ctx.credentials?.(hint) ?? {}),
      };

      const out: (ArrayBuffer | null)[] = [];
      for (const [index, uid] of source.instances.entries()) {
        if (ctx.signal?.aborted) break;
        try {
          const response = await ctx.fetch(`${seriesUrl}/instances/${uid}`, {
            headers,
            signal: ctx.signal,
          });
          if (!response.ok) {
            out.push(null);
            continue;
          }
          const body = new Uint8Array(await response.arrayBuffer());
          const contentType = response.headers.get("content-type") ?? "";
          const boundary = boundaryOf(contentType);
          const part = boundary ? firstDicomPart(body, boundary) : body;
          out.push(
            part
              ? part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) as ArrayBuffer
              : null,
          );
        } catch {
          out.push(null);
        }
        if (index % 10 === 0) {
          ctx.onProgress?.({
            nodeId: source.nodeId,
            msg: `wado-rs: ${index + 1}/${source.instances.length}`,
            frac: (index + 1) / source.instances.length,
          });
        }
      }
      return out;
    },
  };
}

/** Register the WADO-RS source. */
export function registerWadoRs(): void {
  registerInstanceSource(wadoRsSource());
}
