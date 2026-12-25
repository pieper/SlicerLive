// Subject Hierarchy (folders) — the pure math of mrson `folder` nodes. A member (data node or nested
// folder) points at its container with refs.folder = [id], the same direction as refs.transform; a
// folder with `visible: false` hides its whole branch (Slicer's vtkMRMLFolderDisplayNode branch
// visibility). No side effects; RAS/geometry-free.
//
// deno test -A --no-check logic/hierarchy.test.ts
import type { MrsonNode } from "../render/mrson.ts";

type Refs = Record<string, string[]> | undefined;

/** The folder a node sits in (its refs.folder), or undefined at the top level. */
export function parentFolderId(node: MrsonNode | undefined): string | undefined {
  return ((node?.refs as Refs)?.folder ?? [])[0];
}

/** The chain of folder ids from a node's immediate folder up to the root (cycle-safe). */
export function folderChain(node: MrsonNode | undefined, nodes: Map<string, MrsonNode>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = parentFolderId(node);
  while (cur && !seen.has(cur)) {
    seen.add(cur); out.push(cur);
    cur = parentFolderId(nodes.get(cur));
  }
  return out;
}

/** Slicer's effective visibility: the node's own `visible` (default true) AND every ancestor
 *  folder's `visible` (default true). `own` lets a caller pass the display node's visibility when the
 *  data node itself carries none (meshes keep visibility on modelDisplay). */
export function effectiveVisible(node: MrsonNode | undefined, nodes: Map<string, MrsonNode>, own?: boolean): boolean {
  if (!node) return false;
  const self = own ?? (node.visible !== false);
  if (!self) return false;
  for (const fid of folderChain(node, nodes)) {
    const f = nodes.get(fid);
    if (f && f.type === "folder" && f.visible === false) return false;
  }
  return true;
}

/** Direct children of a folder (or of the root when `folderId` is undefined), in insertion order. */
export function childrenOf(folderId: string | undefined, nodes: Iterable<MrsonNode>): MrsonNode[] {
  const out: MrsonNode[] = [];
  for (const n of nodes) if (parentFolderId(n) === folderId) out.push(n);
  return out;
}
