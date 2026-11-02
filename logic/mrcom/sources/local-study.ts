// "local-study": the instances are already here.
//
// The lightest and most important source. It covers a ctkDICOMDatabase (logic/dicomdb/), a granted
// File System Access folder, a package a scene arrived in, and a page that already loaded the
// series — all of them, with no code of their own, because the LOOKUP IS INJECTED. A host that can
// turn a SOPInstanceUID into bytes registers this with that function and is done.

import type { DicomSourceRef } from "../format.ts";
import { type InstanceSource, registerInstanceSource, type ResolveCtx, type RetrieveHint } from "../resolvers.ts";

/** Bytes for one instance, or null when this store does not have it. */
export type InstanceLookup = (
  sopInstanceUID: string,
  source: DicomSourceRef,
) => Promise<ArrayBuffer | null> | ArrayBuffer | null;

export interface LocalStudyOptions {
  /** How to find an instance. Return null for "not here" - never throw for a miss. */
  lookup: InstanceLookup;
  /** Override the scheme, for a second local store under its own name. */
  scheme?: string;
}

/**
 * Build a local-study source.
 *
 * @param options see LocalStudyOptions
 * @returns the source, ready to register
 */
export function localStudySource(options: LocalStudyOptions): InstanceSource {
  const scheme = options.scheme ?? "local-study";
  return {
    scheme,
    canResolve: () => true,
    async fetchInstances(source: DicomSourceRef, _hint: RetrieveHint, ctx: ResolveCtx) {
      const out: (ArrayBuffer | null)[] = [];
      for (const [index, uid] of source.instances.entries()) {
        if (ctx.signal?.aborted) break;
        let bytes: ArrayBuffer | null = null;
        try {
          bytes = await options.lookup(uid, source);
        } catch {
          // A store that throws on a miss is a store that has a miss.
          bytes = null;
        }
        out.push(bytes);
        if (index % 25 === 0) {
          ctx.onProgress?.({
            nodeId: source.nodeId,
            msg: `${scheme}: ${index + 1}/${source.instances.length}`,
            frac: (index + 1) / source.instances.length,
          });
        }
      }
      return out;
    },
  };
}

/** Register a local-study source. Convenience over `registerInstanceSource(localStudySource(…))`. */
export function registerLocalStudy(options: LocalStudyOptions): void {
  registerInstanceSource(localStudySource(options));
}
