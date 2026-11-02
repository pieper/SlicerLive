// "mcp": ask a host-supplied MCP tool where the instances are.
//
// The point is that this library does not embed any particular archive's API shape. An agent
// session with an IDC MCP server attached - or a site's own server - resolves through it, and
// MRCOM learns nothing about either. The host owns the tool name and the argument shape; all that
// is fixed here is what comes back.
//
// The tool may answer in two ways:
//   - with BYTES, as base64 or a byte array per instance, when the server can serve them; or
//   - with a HINT, when it only knows where they are, which this hands back for the next source
//     in the chain to act on (an `s3` or `wado-rs` hint is the usual answer).

import type { DicomSourceRef } from "../format.ts";
import {
  type InstanceSource,
  instanceSourceFor,
  registerInstanceSource,
  type ResolveCtx,
  type RetrieveHint,
} from "../resolvers.ts";

export interface McpHint extends RetrieveHint {
  scheme: "mcp";
  /** The tool to call. Default "resolve_dicom_series". */
  tool?: string;
  /** Extra arguments merged into the call, e.g. a collection name. */
  args?: Record<string, unknown>;
}

/** What a tool may return. Anything else is treated as "could not resolve". */
interface McpAnswer {
  /** Per instance, in the order asked: base64 or a byte array. */
  instances?: (string | number[] | null)[];
  /** Or: where to get them, handed to the registered source for that scheme. */
  hint?: RetrieveHint;
}

const fromBase64 = (value: string): ArrayBuffer => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
};

/**
 * An MCP-bridged source.
 *
 * @returns the source, ready to register
 */
export function mcpSource(): InstanceSource {
  return {
    scheme: "mcp",
    canResolve: (_source, _hint, ctx) => typeof ctx.mcpCall === "function",

    async fetchInstances(source: DicomSourceRef, hint: RetrieveHint, ctx: ResolveCtx) {
      const h = hint as McpHint;
      const miss = () => source.instances.map(() => null);
      if (!ctx.mcpCall) return miss();

      let answer: McpAnswer;
      try {
        answer = await ctx.mcpCall(h.tool ?? "resolve_dicom_series", {
          studyInstanceUID: source.studyInstanceUID,
          seriesInstanceUID: source.seriesInstanceUID,
          sopInstanceUIDs: source.instances,
          ...h.args,
        }) as McpAnswer;
      } catch {
        return miss();
      }
      if (!answer || typeof answer !== "object") return miss();

      if (Array.isArray(answer.instances)) {
        return source.instances.map((_uid, index) => {
          const value = answer.instances![index];
          if (typeof value === "string") return fromBase64(value);
          if (Array.isArray(value)) return new Uint8Array(value).buffer;
          return null;
        });
      }

      // A location instead of bytes: hand it to whoever handles that scheme.
      const next = answer.hint && instanceSourceFor(String(answer.hint.scheme));
      if (next && answer.hint && await next.canResolve(source, answer.hint, ctx)) {
        ctx.onProgress?.({
          nodeId: source.nodeId,
          msg: `mcp: resolved to ${answer.hint.scheme}`,
        });
        return await next.fetchInstances(source, answer.hint, ctx);
      }
      return miss();
    },
  };
}

/** Register the MCP-bridged source. */
export function registerMcp(): void {
  registerInstanceSource(mcpSource());
}
