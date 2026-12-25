// Load a STATIC mrson document (a `*.mrson.json` written by serialize_mrson.py, a session export, or a
// gallery scene) into a LiveScene as if it were a peer's snapshot. The document's `blobBase` is resolved
// against the document URL and becomes the scene's blob base, so the DisplayableManagers fetch bulk by
// content hash exactly as they do from a live server. No peer, no WebSocket: standalone viewing.
import type { LiveScene } from "./livescene.ts";
import { isMrsonScene, type MrsonNode, type MrsonScene } from "./mrson.ts";

/** Delivery order: things other nodes point at first (displays, colour tables, transfer functions,
 *  transforms, folders), then the data they describe, then view state. Managers cope with any order;
 *  this just avoids a burst of placeholder rebuilds. */
const RANK: Record<string, number> = {
  colorTable: 0, transferFunction: 0, transform: 0, folder: 0,
  scalarVolumeDisplay: 1, labelMapDisplay: 1, volumeRenderingDisplay: 1, modelDisplay: 1, markupDisplay: 1,
  image: 2, segmentation: 2, mesh: 2, markup: 2,
  layout: 3, view: 3, camera: 3, sliceComposite: 3, crosshair: 3, interaction: 3, selection: 3, segmentEditor: 3,
};

export interface LoadedDocument { url: string; blobBase: string; nodes: number; byType: Record<string, number> }

export async function loadMrsonDocument(live: LiveScene, url: string, onProgress?: (done: number, total: number) => void): Promise<LoadedDocument> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
  const raw = await r.json();
  if (!isMrsonScene(raw)) throw new Error(`${url} is not an mrson scene`);
  const doc = raw as MrsonScene;
  live.blobBaseHref = new URL(doc.blobBase ?? "blobs/", url).href;
  const nodes = Object.values(doc.nodes ?? {}) as MrsonNode[];
  nodes.sort((a, b) => (RANK[a.type] ?? 2) - (RANK[b.type] ?? 2));
  const byType: Record<string, number> = {};
  let done = 0;
  for (const n of nodes) {
    byType[n.type] = (byType[n.type] ?? 0) + 1;
    await live.receiveEvent({ event: "NodeAdded", node: n }, "document");
    if (onProgress && (++done % 25 === 0 || done === nodes.length)) onProgress(done, nodes.length);
  }
  await live.receiveEvent({ event: "SnapshotComplete" }, "document");
  return { url, blobBase: live.blobBaseHref, nodes: nodes.length, byType };
}
