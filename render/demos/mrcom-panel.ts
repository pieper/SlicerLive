// "DICOM Bundle" panel: capture the views, write the scene back as DICOM, and open a bundle again.
//
// Save writes two things into the database directory (logic/mrcom/save-scene.ts): a derived SEG
// series for the segmentations - the object Slicer reads as segments - and one Secondary Capture
// carrying the mrson scene in its MRCOM private block. It never touches ctkDICOM.sql; the panel
// shows the folder and the Import step, which is the whole contract.
//
// Open reads a bundle back into the scene with `put` ops only (logic/mrcom/load.ts), so it merges
// into what is already there instead of clearing it the way SlicerDataBundle's Scene::Connect did.
import type { AppShell } from "./app-shell.ts";
import type { LiveScene } from "../livescene.ts";
import type { LocalBlobStore } from "../../logic/ingest.ts";
import { isWritable, type WritableDirectory } from "../../logic/dicomdb/directory.ts";
import { type SaveSceneReport, saveSceneToDicom } from "../../logic/mrcom/save-scene.ts";
import { peekMrcomManifest, readMrcomBundle } from "../../logic/mrcom/read.ts";
import { loadMrcomIntoScene } from "../../logic/mrcom/load.ts";
import { resolveBundleBulk } from "../../logic/mrcom/resolve.ts";
import type { MrcomModeRequest } from "../../logic/mrcom/format.ts";
import { fetchZarrVolumeNative, type ZarrDesc } from "../zarr.ts";
import { captureViewsInFrame } from "../capture.ts";
import { onSessionChange, session } from "./dicomdb-session.ts";
import { currentProvenance, provenanceIsComplete } from "./annotator-panel.ts";

export interface MrcomPanelOpts {
  live: LiveScene;
  store: LocalBlobStore;
  /** What to capture: the view area. */
  viewRoot: () => HTMLElement;
  /** Re-render the views synchronously, so a WebGPU grab is not blank. */
  render?: () => void;
  onStatus?: (s: string) => void;
}

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function registerMrcomPanel(shell: AppShell, opts: MrcomPanelOpts): void {
  const status = (s: string) => {
    opts.onStatus?.(s);
    shell.setStatus(s);
  };

  let root: HTMLElement | null = null;
  let mode: MrcomModeRequest = "auto";
  let last: SaveSceneReport | null = null;
  let busy = false;
  let capture: { width: number; height: number; blank: string[] } | null = null;
  let captured: { rgba: Uint8Array; width: number; height: number } | undefined;

  const segmentationNodes = () =>
    [...opts.live.nodes.values()].filter((n) => n.type === "segmentation" && !!n.zarr);

  /**
   * Which series the bundle records as its primary parent.
   *
   * ReferencedSeriesSequence item 0 is normatively the parent (MRCOM-SCENE-BUNDLE.md section 3),
   * so it should be the series the scene is ABOUT: the one the segmentation was drawn on. Only
   * when there is no segmentation does "the last one opened" have to do.
   */
  function primaryParent(): string | undefined {
    for (const node of segmentationNodes()) {
      const sourceId = ((node.refs as Record<string, string[]> | undefined)?.source ?? [])[0];
      const uid = sourceId
        ? opts.live.nodes.get(sourceId)?.dicom?.seriesInstanceUID
        : undefined;
      if (uid && session.loaded.some((s) => s.seriesInstanceUID === uid)) return uid;
    }
    return session.loaded[session.loaded.length - 1]?.seriesInstanceUID;
  }

  /** A segmentation's labelmap voxels, from its zarr descriptor through the blob store. */
  async function labelmap(nodeId: string): Promise<Uint8Array | null> {
    const node = opts.live.nodes.get(nodeId);
    const zarr = node?.zarr as ZarrDesc | undefined;
    if (!zarr) return null;
    const volume = await fetchZarrVolumeNative(opts.live.blobBase(), zarr);
    const data = volume.data;
    // A labelmap is |u1; anything else is narrowed rather than reinterpreted, because a SEG frame
    // is a per-voxel label comparison and a wider type would compare the wrong bytes.
    if (data instanceof Uint8Array) return data;
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = Number(data[i]) & 0xff;
    return out;
  }

  async function grab(): Promise<void> {
    const report = await captureViewsInFrame(opts.viewRoot(), { render: opts.render });
    captured = { rgba: report.rgba, width: report.width, height: report.height };
    capture = { width: report.width, height: report.height, blank: report.blank };
    status(
      `captured ${report.width}x${report.height} from ${report.canvases} view(s)` +
        (report.blank.length ? ` - ${report.blank.join("; ")}` : ""),
    );
    render();
  }

  async function save(): Promise<void> {
    if (busy) return;
    const directory = session.directory;
    if (!directory) {
      status("open a DICOM database first - the save goes into its directory");
      return;
    }
    if (!isWritable(directory)) {
      status(
        `${directory.describe()} is open read-only. Re-open it with "Open database…" and allow ` +
          `write access when the browser asks.`,
      );
      return;
    }
    if (!session.loaded.length) {
      status(
        "no series loaded from the database: a SEG references its source instances per frame, and " +
          "the bundle inherits patient and study from a real instance",
      );
      return;
    }
    busy = true;
    render();
    try {
      if (!captured) await grab();
      status("writing…");
      const report = await saveSceneToDicom({
        directory: directory as WritableDirectory,
        nodes: opts.live.nodes,
        blobs: (hash) => Promise.resolve(opts.store.get(hash) ?? null),
        sourceSeries: session.loaded,
        primaryParentSeries: primaryParent(),
        labelmap,
        screenshot: captured,
        mode,
        provenance: currentProvenance("mrcom-poc"),
        bundle: { producer: "SlicerLive", producerVersion: "mrcom-poc" },
      });
      last = report;
      status(
        `wrote ${report.files.length} file(s) to ${report.folder}` +
          (report.segmentations.length
            ? `: ${report.segmentations.length} SEG + the scene bundle`
            : ": the scene bundle (no segmentation had voxels)"),
      );
    } catch (error) {
      status(`save failed: ${(error as Error).message}`);
    } finally {
      busy = false;
      render();
    }
  }

  /** Read a bundle back into the scene. */
  async function openBundle(bytes: Uint8Array, label: string): Promise<void> {
    const peek = await peekMrcomManifest(bytes);
    if (peek.kind !== "mrcom") {
      status(
        peek.kind === "stripped"
          ? `${label}: an MRCOM bundle whose private block was removed - a de-identifier strips ` +
            `private tags by default, which leaves the picture and takes the scene`
          : `${label}: not an MRCOM bundle`,
      );
      return;
    }
    const bundle = await readMrcomBundle(bytes);

    // A reference-mode bundle carries no voxels. Resolve them BEFORE the scene reaches the
    // renderer, which then sees an ordinary mrson scene and needs no changes
    // (docs/MRCOM-PLAN.md section 3.8).
    let nodes = bundle.nodes;
    let resolved = "";
    if (bundle.required.length) {
      status(`${label}: resolving ${bundle.required.length} referenced blob(s)…`);
      const result = await resolveBundleBulk(bundle.manifest, bundle.nodes, opts.store, {
        onProgress: (p) => status(`${label}: ${p.msg}`),
      });
      nodes = result.nodes;
      const problems = result.sources.flatMap((s) => s.problems);
      resolved = result.sources.length
        ? `; ${result.sources.filter((s) => s.chunks).length}/${result.sources.length} source(s) ` +
          `resolved${problems.length ? ` — ${problems.join("; ")}` : ""}`
        : "";
    }

    const result = await loadMrcomIntoScene(opts.live, opts.store, { ...bundle, nodes }, {
      onCollision: "rename",
    });
    status(
      `${label}: ${result.added.length} node(s) added, ${bundle.blobs.size} blob(s) embedded` +
        (bundle.required.length ? `, ${bundle.required.length} referenced` : "") + resolved,
    );
    render();
  }

  function render(): void {
    if (!root) return;
    const directory = session.directory;
    const segs = segmentationNodes();
    const info = root.querySelector(".mrcom-save-body") as HTMLElement;
    info.innerHTML = `
      <ul class="sl-list">
        <li>Database: ${
      directory
        ? escape(directory.describe()) + (isWritable(directory) ? "" : " <b>(read-only)</b>")
        : "<span class='sl-hint'>none open</span>"
    }</li>
        <li>Source series: ${
      session.loaded.length
        ? session.loaded.map((s) => escape(s.description || s.seriesInstanceUID)).join(", ")
        : "<span class='sl-hint'>none loaded</span>"
    }</li>
        <li>Segmentations: ${
      segs.length ? segs.map((s) => escape(String(s.name ?? s.id))).join(", ") : "<span class='sl-hint'>none</span>"
    }</li>
        <li>Attribution: ${
      provenanceIsComplete()
        ? escape(currentProvenance().annotator?.name ?? "")
        : `<b>incomplete</b> <span class='sl-hint'>— see the Annotator panel</span>`
    }</li>
        <li>Capture: ${
      capture
        ? `${capture.width}&times;${capture.height}${capture.blank.length ? " <b>(blank views)</b>" : ""}`
        : "<span class='sl-hint'>not taken - one is made automatically on save</span>"
    }</li>
      </ul>
      ${
      last
        ? `<h3>Last save</h3>
           <p><code>${escape(last.location)}</code></p>
           <ul class="sl-list">${
          last.files.map((f) => `<li><code>${escape(f.path.split("/").pop() ?? f.path)}</code> ${kb(f.bytes)} <span class="sl-hint">${f.kind}</span></li>`).join("")
        }</ul>
           <p class="sl-callout">${escape(last.importHint)}</p>
           ${
          last.notes.length
            ? `<ul class="sl-list">${last.notes.map((n) => `<li class="sl-hint">${escape(n)}</li>`).join("")}</ul>`
            : ""
        }`
        : ""
    }`;
    for (const button of root.querySelectorAll<HTMLButtonElement>("button[data-act]")) {
      button.disabled = busy;
    }
  }

  shell.registerPanel({
    id: "mrcom",
    title: "DICOM Bundle",
    order: 9,
    mount(el) {
      root = el;
      el.innerHTML = `
        <h2>DICOM Bundle</h2>
        <p class="sl-hint">Save this scene back into the DICOM database as standard objects: a SEG
          series for the segmentations, and one Secondary Capture carrying the scene itself
          (MRCOM). Nothing existing is modified - new files go in a new folder, which Slicer's
          DICOM module then imports.</p>
        <div class="sl-row">
          <label>Bulk
            <select data-mode>
              <option value="auto" selected>auto (reference the images, embed the rest)</option>
              <option value="embed">embed everything</option>
              <option value="reference">reference everything</option>
            </select>
          </label>
        </div>
        <div class="sl-row">
          <button data-act="capture">Capture views</button>
          <button class="sl-primary" data-act="save">Save to database</button>
        </div>
        <div class="sl-row">
          <button data-act="open">Open bundle&hellip;</button>
          <span class="sl-hint">a .dcm written by this panel, or by Slicer</span>
        </div>
        <input type="file" accept=".dcm,application/dicom" hidden>
        <div class="mrcom-save-body"></div>`;
      (el.querySelector("select[data-mode]") as HTMLSelectElement)
        .addEventListener("change", (event) => {
          mode = (event.target as HTMLSelectElement).value as MrcomModeRequest;
          // A new mode invalidates nothing about the capture, only the next write.
          status(`bulk mode: ${mode}`);
        });
      (el.querySelector('[data-act="capture"]') as HTMLButtonElement)
        .addEventListener("click", () => void grab());
      (el.querySelector('[data-act="save"]') as HTMLButtonElement)
        .addEventListener("click", () => void save());
      const input = el.querySelector("input[type=file]") as HTMLInputElement;
      (el.querySelector('[data-act="open"]') as HTMLButtonElement)
        .addEventListener("click", () => input.click());
      input.addEventListener("change", async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          await openBundle(new Uint8Array(await file.arrayBuffer()), file.name);
        } catch (error) {
          status(`${file.name}: ${(error as Error).message}`);
        }
        input.value = "";
      });
      onSessionChange(render);
      render();
    },
    onShow: render,
  });

  // Harness hooks (the load-panel.ts precedent): the whole save/open round trip without clicking.
  Object.assign(globalThis, {
    __mrcomCapture: () => grab().then(() => capture),
    __mrcomSave: async (options: { mode?: MrcomModeRequest; folder?: string } = {}) => {
      if (options.mode) mode = options.mode;
      if (options.folder) {
        // A fixed folder, so a test can assert on paths.
        const directory = session.directory;
        if (!directory || !isWritable(directory)) throw new Error("no writable database open");
        if (!captured) await grab();
        last = await saveSceneToDicom({
          directory: directory as WritableDirectory,
          folder: options.folder,
          nodes: opts.live.nodes,
          blobs: (hash) => Promise.resolve(opts.store.get(hash) ?? null),
          sourceSeries: session.loaded,
          primaryParentSeries: primaryParent(),
          labelmap,
          screenshot: captured,
          mode,
          provenance: currentProvenance("mrcom-poc"),
          bundle: { producer: "SlicerLive", producerVersion: "mrcom-poc" },
        });
        render();
      } else {
        await save();
      }
      return last && {
        folder: last.folder,
        location: last.location,
        files: last.files,
        notes: last.notes,
        mode: last.bundle.mode,
        segmentations: last.segmentations.map((s) => ({
          sopInstanceUID: s.sopInstanceUID,
          seriesInstanceUID: s.seriesInstanceUID,
          numberOfFrames: s.numberOfFrames,
          segments: s.segments,
        })),
        bundle: {
          sopInstanceUID: last.bundle.sopInstanceUID,
          seriesInstanceUID: last.bundle.seriesInstanceUID,
          studyInstanceUID: last.bundle.studyInstanceUID,
          embeddedBlobs: last.bundle.embeddedBlobs,
          referencedHashes: last.bundle.referencedHashes.length,
          bytes: last.bundle.bytes.byteLength,
          pixels: last.bundle.pixels,
        },
      };
    },
    /** Read a bundle back out of the directory it was saved into. */
    __mrcomOpenSaved: async (path: string) => {
      const directory = session.directory;
      if (!directory) throw new Error("no database open");
      const bytes = await directory.readFile(path);
      if (!bytes) throw new Error(`${path} is not in ${directory.describe()}`);
      await openBundle(bytes, path);
      return { bytes: bytes.byteLength };
    },
    __mrcomPeek: async (path: string) => {
      const directory = session.directory;
      if (!directory) throw new Error("no database open");
      const bytes = await directory.readFile(path);
      if (!bytes) throw new Error(`${path} is not in ${directory.describe()}`);
      const peek = await peekMrcomManifest(bytes);
      return { kind: peek.kind, manifest: peek.manifest };
    },
  });
}
