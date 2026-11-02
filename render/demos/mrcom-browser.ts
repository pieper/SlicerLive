// mrcom — the MRCOM proof of concept: browse the DICOM database 3D Slicer keeps, open a study,
// segment it, and save the result back as DICOM that Slicer reads.
//
// It is the BIR demo's job done against a LOCAL database instead of IDC: the same
// patient -> study -> series browse, the same SlicerLive MPR views, but the series come from a
// ctkDICOMDatabase the user points at with File System Access (or one served over HTTP with
// ?db=<url>), and the scene goes back as standard objects - a SEG series for the segmentations and
// one Secondary Capture carrying the mrson scene in its MRCOM private block.
//
// The chrome is the native app shell rather than BIR's reader toolbar, because the segment editor,
// the volume controls and the save panel are app-shell panels and re-rolling them here would be
// re-rolling SlicerLive. docs/MRCOM-PLAN.md section 7 has the milestone this page closes.
//
// Bundle:
//   deno run -A npm:esbuild@0.21.5 render/demos/mrcom-browser.ts --bundle --format=esm \
//     --outfile=render/demos/mrcom.js
//
// Query params:
//   ?db=<url>     open a database published over HTTP (Range requests) instead of picking one
//   ?series=<uid> open this series as soon as the database is open
import { initDevice } from "../device.ts";
import { mountLiveViews } from "../moduleserver/live-views.ts";
import { installIntrospection, type SlicerLiveHook } from "../introspect.ts";
import { type AppShell, mountAppShell } from "./app-shell.ts";
import { cellsFor, DEFAULT_LAYOUT, layoutList } from "../../logic/layouts.ts";
import { registerVolumesPanel } from "./volumes-panel.ts";
import { registerSegEditorPanel } from "./seg-editor-panel.ts";
import { registerDicomDbPanel } from "./dicomdb-panel.ts";
import { registerMrcomPanel } from "./mrcom-panel.ts";
import { registerAnnotatorPanel } from "./annotator-panel.ts";
import { installSegHooks } from "./seg-hooks.ts";
import { commitPaint, paintStroke } from "../../logic/segmentation-editor.ts";
import { LocalBlobStore } from "../../logic/ingest.ts";
import { session } from "./dicomdb-session.ts";

const status = (m: string) => {
  const el = document.getElementById("status");
  if (el) el.textContent = m;
};

async function main() {
  if (!(navigator as unknown as { gpu?: unknown }).gpu) {
    status("WebGPU not available — use Chrome 113+.");
    return;
  }
  const params = new URLSearchParams(location.search);
  const gpu = await initDevice();
  const appEl = document.getElementById("app")!;
  const shell: AppShell = mountAppShell(appEl, { title: "SlicerLive · MRCOM" });
  const viewsEl = document.createElement("div");
  viewsEl.id = "views";
  viewsEl.style.cssText = "position:absolute;inset:0";
  shell.main.appendChild(viewsEl);

  const store = new LocalBlobStore();
  let hook: SlicerLiveHook | null = null;
  // Standalone: no ModuleServer peer. The URLs are only used if `connect` is turned on.
  const views = mountLiveViews(gpu, viewsEl, {
    httpBase: "http://localhost:2131/mrson/",
    wsUrl: "ws://localhost:2132/",
    connect: false,
    onStatus: status,
    onFrame: () => hook?.frameRendered(),
    onNativePaint: (segId, segment, points, mode, radiusMm, sphere, normal) => {
      void paintStroke(views.live, segId, points, { segment, radiusMm, mode, sphere, normal });
    },
    onNativePaintCommit: (segId) => {
      void commitPaint(views.live, store, segId).then((v) => {
        if (v >= 0) status(`painted: ${v} voxels`);
      });
    },
  });

  hook = installIntrospection({
    getCamera: () => {
      const c = views.camera();
      return {
        azimuth: 0,
        elevation: 0,
        distance: Math.hypot(
          c.position[0] - c.focalPoint[0],
          c.position[1] - c.focalPoint[1],
          c.position[2] - c.focalPoint[2],
        ),
        ...c,
      };
    },
    setCamera: () => {/* camera edits go through LiveScene ops */},
    render: () => views.resize(),
    extra: () => ({
      nodes: views.live.nodes.size,
      cells: views.cells(),
      database: session.database?.describe() ?? null,
      loadedSeries: session.loaded.length,
    }),
  });

  // Layout: Slicer's catalog, same as the app shell's picker.
  let layoutId = DEFAULT_LAYOUT;
  const relayout = (rect: DOMRect) =>
    views.setCells(
      cellsFor(layoutId, rect.width, rect.height, rect.left, rect.top).map((c) => ({
        id: c.view,
        kind: c.kind,
        name: c.view,
        view: c.px,
      })),
    );
  const select = document.createElement("select");
  select.className = "sl-module-select";
  select.title = "Layout";
  for (const layout of layoutList()) {
    const option = document.createElement("option");
    option.value = String(layout.id);
    option.textContent = layout.name;
    select.appendChild(option);
  }
  select.value = String(layoutId);
  select.addEventListener("change", () => {
    layoutId = Number(select.value);
    relayout(shell.main.getBoundingClientRect());
  });
  shell.toolbar.appendChild(select);
  shell.onMainResize(relayout);

  installSegHooks(views.live, store);

  shell.registerPanel({
    id: "about",
    title: "About",
    order: 0,
    mount(el) {
      el.innerHTML = `
        <h2>MRCOM</h2>
        <p>An mrson scene in DICOM: the binding that replaces Slicer's SlicerDataBundle.</p>
        <ol class="sl-list">
          <li><b>DICOM Database</b> — point at the folder holding <code>ctkDICOM.sql</code> and open a series.</li>
          <li><b>Segment Editor</b> — paint or threshold a segmentation over it.</li>
          <li><b>DICOM Bundle</b> — save it back: a SEG series Slicer reads as segments, plus one
            Secondary Capture carrying the whole scene.</li>
        </ol>
        <p class="sl-callout">Nothing modifies <code>ctkDICOM.sql</code>. A save writes new files
          into a new folder; Slicer's DICOM module Import indexes them, which is also what keeps its
          denormalized columns and tag cache correct.</p>
        <p class="sl-hint">A database published over HTTP can be opened with
          <code>?db=&lt;url&gt;</code>, which is also how the browser test drives this page.</p>`;
    },
  });
  registerDicomDbPanel(shell, {
    live: views.live,
    store,
    onStatus: status,
    onLoaded: ({ dims, ijkToRAS }) => {
      // Frame the views on what was just opened, so a series appears without touching the camera.
      const lo: [number, number, number] = [Infinity, Infinity, Infinity];
      const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (let corner = 0; corner < 8; corner++) {
        const i = corner & 1 ? dims[0] - 1 : 0;
        const j = corner & 2 ? dims[1] - 1 : 0;
        const k = corner & 4 ? dims[2] - 1 : 0;
        for (let r = 0; r < 3; r++) {
          const v = ijkToRAS[r * 4] * i + ijkToRAS[r * 4 + 1] * j + ijkToRAS[r * 4 + 2] * k +
            ijkToRAS[r * 4 + 3];
          if (v < lo[r]) lo[r] = v;
          if (v > hi[r]) hi[r] = v;
        }
      }
      views.fitVolume(lo, hi, ijkToRAS);
    },
  });
  registerAnnotatorPanel(shell, { onStatus: status });
  registerVolumesPanel(shell, { live: views.live, onStatus: status });
  registerSegEditorPanel(shell, { live: views.live, store, onStatus: status });
  registerMrcomPanel(shell, {
    live: views.live,
    store,
    viewRoot: () => viewsEl,
    render: () => views.resize(),
    onStatus: status,
  });

  Object.assign(globalThis, { __views: views, __shell: shell, __store: store });
  status("ready — open a DICOM database to start");

  // ?series=<uid>: open it once the database is up, for a one-URL demo and for the harness.
  const wanted = params.get("series");
  if (wanted) {
    const open = globalThis as unknown as { __openDicomSeries(uid: string): Promise<unknown> };
    const waitForDatabase = async () => {
      for (let i = 0; i < 100 && !session.database; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (session.database) await open.__openDicomSeries(wanted);
    };
    void waitForDatabase().catch((error) => status(`?series=: ${(error as Error).message}`));
  }
}

main().catch((e) => status("error: " + (e as Error).message));
