// Where a referenced instance's BYTES come from — a registry, not a hard-coded list.
//
// A bundle names instances by SOPInstanceUID, which is archive-independent and permanent, and
// carries `retrieve[]` hints that say where they were last seen. This maps a hint's `scheme` to
// something that can fetch. docs/MRCOM-PLAN.md section 3.8a.
//
// The shape matters more than the sources shipped with it. A credentialed source (signed S3, GCS,
// Azure, a bearer-token DICOMweb) must be a new file plus one registerInstanceSource call, with
// nothing in the format, the manifest or resolve.ts changing - which is why `credentials` and
// `canResolve` are in the interface from the start rather than added when the first one appears.
//
// CREDENTIALS ARE NEVER IN A BUNDLE. A hint names a location and a scheme; the reader's
// environment supplies the authority, through ResolveCtx.credentials.

import type { DicomSourceRef, RetrieveHint } from "./format.ts";

export type { RetrieveHint };

/** What a source may use to do its work. Everything injectable, so a test needs no network. */
export interface ResolveCtx {
  /** Overridable: retry, backoff, a proxy, or a fetch that throws in a no-egress context. */
  fetch: typeof fetch;
  /** Headers or a pre-signed URL for a hint that needs authority. Never read from the bundle. */
  credentials?: (hint: RetrieveHint) => Promise<Record<string, string> | null>;
  /** A host-supplied MCP bridge, so an agent session can resolve through an attached server. */
  mcpCall?: (tool: string, args: unknown) => Promise<unknown>;
  onProgress?: (p: { nodeId?: string; msg: string; frac?: number }) => void;
  signal?: AbortSignal;
}

export interface InstanceSource {
  /** The `scheme` of the hints this handles: "local-study", "s3", "wado-rs", "idc", "mcp", … */
  scheme: string;
  /**
   * Can this source act on this hint, here, now?
   *
   * FALSE RATHER THAN THROWING is the contract: resolution falls through to the next hint, so a
   * source with no credential available must decline rather than fail the whole bundle.
   */
  canResolve(source: DicomSourceRef, hint: RetrieveHint, ctx: ResolveCtx): boolean | Promise<boolean>;
  /**
   * The instance bytes, in `source.instances` order. A sparse result is allowed - a null entry
   * means "not found here", and the caller reports which UIDs are missing.
   */
  fetchInstances(
    source: DicomSourceRef,
    hint: RetrieveHint,
    ctx: ResolveCtx,
  ): Promise<(ArrayBuffer | null)[]>;
}

const registry = new Map<string, InstanceSource>();

/**
 * Register a source. A second registration for the same scheme replaces the first, so a host can
 * override a shipped source (an authenticated wado-rs over the plain one) without forking.
 *
 * @param source the source
 */
export function registerInstanceSource(source: InstanceSource): void {
  registry.set(source.scheme, source);
}

/** Every registered source, in registration order. */
export function instanceSources(): readonly InstanceSource[] {
  return [...registry.values()];
}

/** The source registered for a scheme, if any. */
export function instanceSourceFor(scheme: string): InstanceSource | undefined {
  return registry.get(scheme);
}

/** Forget every registration. For tests; a host should not need it. */
export function clearInstanceSources(): void {
  registry.clear();
}
