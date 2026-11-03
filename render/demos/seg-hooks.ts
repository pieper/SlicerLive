// The segment editor's `window.__*` hooks, in one place.
//
// render/demos/seg-editor-panel.ts talks to the scene only through these, so that the panel works
// the same whether the page is the full SlicerLive app or a smaller demo. They used to be inline in
// slicer-app.ts; the MRCOM proof of concept is the second page that needs exactly this set, and two
// copies of the wiring would be two places for the panel's contract to drift.
import type { LiveScene } from "../livescene.ts";
import type { LocalBlobStore } from "../../logic/ingest.ts";
import {
  addSegment,
  applyEffect,
  computeStats,
  createSegmentation,
} from "../../logic/segmentation-editor.ts";
import { setTelemetry, SessionTelemetry, telemetry, telemetryGaps } from "../../logic/telemetry.ts";

/**
 * Install the hooks seg-editor-panel.ts expects.
 *
 * @param live the scene
 * @param store where new labelmap blobs go
 */
export function installSegHooks(live: LiveScene, store: LocalBlobStore): void {
  Object.assign(globalThis, {
    __createSegmentation: (sourceImageId: string) => createSegmentation(live, store, sourceImageId),
    __addSegment: (segId: string) => addSegment(live, segId),
    __applyEffect: (segId: string, effect: string, params: Record<string, unknown>) =>
      applyEffect(
        live,
        store,
        segId,
        effect as Parameters<typeof applyEffect>[3],
        params as Parameters<typeof applyEffect>[4],
      ),
    __segmentations: () =>
      [...live.nodes.values()].filter((n) => n.type === "segmentation").map((n) => ({
        segId: n.id,
        name: n.name,
        segments: n.segments ?? [],
      })),
    __setSegmentProp: (segId: string, labelValue: number, prop: string, value: unknown) => {
      const node = live.nodes.get(segId);
      if (!node) return;
      const segments = ((node.segments as { labelValue: number }[]) ?? []).map((s) =>
        s.labelValue === labelValue ? { ...s, [prop]: value } : s
      );
      live.write({ op: "patch", id: segId, path: "#/segments", value: segments });
    },
    __segmentStats: (segId: string) => computeStats(live, segId),
    __setSegTool: (segId: string, tool: string, params: { diameterMm?: number; sphere?: boolean; segment?: number }) => {
      const id = "local-segmentEditor";
      const node = {
        type: "segmentEditor",
        id,
        name: "Segment Editor",
        activeEffect: tool,
        selectedSegmentId: params.segment ?? 1,
        params: {
          BrushAbsoluteDiameter: String(params.diameterMm ?? 8),
          BrushSphere: params.sphere ? "1" : "0",
        },
        refs: { segmentation: [segId] },
        origin: { local: true },
      };
      if (live.nodes.has(id)) {
        live.write({ op: "patch", id, path: "#/activeEffect", value: tool });
        live.write({ op: "patch", id, path: "#/selectedSegmentId", value: params.segment ?? 1 });
        live.write({ op: "patch", id, path: "#/params", value: node.params });
        live.write({ op: "patch", id, path: "#/refs", value: { segmentation: [segId] } });
      } else {
        live.write({ op: "put", id, node });
      }
    },
    // The session record (logic/telemetry.ts). Exposed because it is the thing to collect at the end
    // of a real annotation session, and because it is how a test observes that the display kept up:
    // the bake counts and latencies are only meaningful from inside the page.
    __telemetry: () => JSON.parse(JSON.stringify(telemetry().summary())),
    __telemetryGaps: () => telemetryGaps(telemetry().summary()),
    /** Start recording a new case. Provenance and subject are carried into the report. */
    __telemetryReset: (subject?: Record<string, unknown>) => {
      const t = setTelemetry(new SessionTelemetry());
      if (subject) t.subject = subject;
      return t.session;
    },
    __segTool: () => {
      const node = live.nodes.get("local-segmentEditor");
      return node
        ? {
          activeEffect: node.activeEffect,
          diameterMm: Number((node.params as Record<string, string>)?.BrushAbsoluteDiameter ?? 8),
          sphere: (node.params as Record<string, string>)?.BrushSphere === "1",
        }
        : { activeEffect: "", diameterMm: 8, sphere: false };
    },
  });
  // volumes-panel.ts owns a richer __volumeList (it carries the display node and the active one),
  // so this only fills in for a page that has no Volumes panel.
  const global = globalThis as unknown as Record<string, unknown>;
  if (typeof global.__volumeList !== "function") {
    global.__volumeList = () =>
      [...live.nodes.values()].filter((n) => n.type === "image").map((n) => ({
        imageId: n.id,
        name: String(n.name ?? n.id),
      }));
  }
}
