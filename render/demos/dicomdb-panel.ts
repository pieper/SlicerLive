// "DICOM Database" panel: browse a ctkDICOMDatabase - the one 3D Slicer keeps - and open a series.
//
// Two ways in, because the browser gives only one of them a user gesture:
//   - "Open database…" picks the directory with File System Access (Chrome/Edge). Write access is
//     requested, because the save panel writes into the same directory; a read-only grant still
//     browses, and the save panel then says what to do about it.
//   - `?db=<url>` reads a database published over HTTP with Range requests, and `?dbwrite=1` lets a
//     save PUT back into it. That is how the T3 harness drives this panel, since CDP cannot click a
//     directory picker - and it is the only way in for a browser with no File System Access at all
//     (Firefox, Safari), where a small local server in front of the database directory gives both
//     halves of the flow.
//
// Everything about the database itself is in logic/dicomdb/; this file is DOM and nothing else.
// Opening a series goes through logic/readers/dicom-series.ts - the same reconstruction the rest of
// SlicerLive uses - and then records the series' DICOM provenance on the image node, which is what
// makes an MRCOM bundle able to REFERENCE the archive's pixels instead of embedding them.
import type { AppShell } from "./app-shell.ts";
import type { LiveScene } from "../livescene.ts";
import { loadVolumeIntoScene, type LocalBlobStore } from "../../logic/ingest.ts";
import {
  CTK_DATABASE_FILE,
  openCtkDicomDatabase,
  type PatientRow,
  type InstanceRow,
  type SeriesRow,
  type StudyRow,
} from "../../logic/dicomdb/ctk.ts";
import {
  type DatabaseDirectory,
  type DirectoryHandleLike,
  fsaDatabaseDirectory,
  httpDatabaseDirectory,
  isWritable,
} from "../../logic/dicomdb/directory.ts";
import { groupSeries, parseInstances, reconstructSeries } from "../../logic/readers/dicom-series.ts";
import { voxelDigest, type VoxelArray } from "../../logic/mrcom/voxels.ts";
import { registerLocalStudy } from "../../logic/mrcom/sources/local-study.ts";
import { addLoadedSeries, onSessionChange, session, setDatabase } from "./dicomdb-session.ts";

export interface DicomDbPanelOpts {
  live: LiveScene;
  store: LocalBlobStore;
  onStatus?: (s: string) => void;
  /** Called after a series is loaded, so the demo can frame the views on it. */
  onLoaded?: (info: { imageId: string; dims: [number, number, number]; ijkToRAS: number[] }) => void;
}

interface PickerWindow {
  showDirectoryPicker?(options?: { mode?: "read" | "readwrite"; id?: string }): Promise<DirectoryHandleLike>;
}

/** Modalities with no image pixels to reconstruct. Each needs its own reader - MRCOM-PLAN.md M6. */
const NON_IMAGE_MODALITIES = new Set(["SEG", "SR", "PR", "RTSTRUCT", "RTPLAN", "RTDOSE", "KO", "REG"]);

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "20231101" -> "2023-11-01". A DA value is 8 digits; anything else is shown as it is. */
const showDate = (value: string | null): string =>
  value && /^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}` : value ?? "";

export function registerDicomDbPanel(shell: AppShell, opts: DicomDbPanelOpts): void {
  const status = (s: string) => {
    opts.onStatus?.(s);
    shell.setStatus(s);
  };

  let root: HTMLElement | null = null;
  let patients: PatientRow[] = [];
  let studies: StudyRow[] = [];
  let series: SeriesRow[] = [];
  let patientUID = "";
  let studyUID = "";
  let busy = false;

  /** Open a directory as a ctkDICOMDatabase, reporting rather than throwing. */
  async function open(directory: DatabaseDirectory): Promise<void> {
    status(`opening ${directory.describe()}/${CTK_DATABASE_FILE}…`);
    try {
      const database = await openCtkDicomDatabase(directory);
      setDatabase(database, directory);
      // Anything the database holds can satisfy a bundle's references, with no code of its own:
      // logic/mrcom/sources/local-study.ts takes the lookup as a parameter.
      registerLocalStudy({
        lookup: async (sopInstanceUID) => {
          const bytes = await database.readInstance(sopInstanceUID);
          return bytes
            ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
            : null;
        },
      });
      patientUID = "";
      studyUID = "";
      patients = await database.patients();
      studies = [];
      series = [];
      // One patient, one study: open them, because a list of one is not a choice. Slicer's own
      // browser does the same when a database holds a single subject.
      if (patients.length === 1) {
        patientUID = patients[0].patientUID;
        studies = await database.studies(patientUID);
        if (studies.length === 1) {
          studyUID = studies[0].studyInstanceUID;
          series = await database.series(studyUID);
        }
      }
      const schema = database.isSupportedSchema()
        ? `schema ${database.schemaVersion()}`
        : `schema ${database.schemaVersion() || "unknown"} - this adapter was written for 0.8.1, ` +
          `so some columns may be missing`;
      status(
        `${directory.describe()}: ${patients.length} patient(s), ${schema}` +
          (isWritable(directory) ? "" : " - read-only, so saving back is unavailable"),
      );
    } catch (error) {
      setDatabase(null, null);
      patients = [];
      status((error as Error).message);
    }
    render();
  }

  async function openPicker(): Promise<void> {
    const picker = (globalThis as unknown as PickerWindow).showDirectoryPicker;
    if (!picker) {
      status(
        "this browser has no File System Access directory picker (Chrome or Edge has one); " +
          "serve the database over HTTP and pass ?db=<url> instead",
      );
      return;
    }
    let handle: DirectoryHandleLike;
    try {
      // readwrite up front: the save panel writes into this same directory, and a grant cannot be
      // upgraded later without another user gesture.
      handle = await picker({ mode: "readwrite", id: "slicerlive-dicom-database" });
    } catch {
      status("no directory chosen");
      return;
    }
    await open(fsaDatabaseDirectory(handle));
  }

  async function choosePatient(uid: string): Promise<void> {
    patientUID = uid;
    studyUID = "";
    series = [];
    studies = session.database ? await session.database.studies(uid) : [];
    render();
  }

  async function chooseStudy(uid: string): Promise<void> {
    studyUID = uid;
    series = session.database ? await session.database.series(uid) : [];
    render();
  }

  /** Load one series into the scene, with its DICOM provenance attached to the image node. */
  async function openSeries(row: SeriesRow): Promise<void> {
    const database = session.database;
    if (!database || busy) return;
    busy = true;
    render();
    try {
      const instances = await database.instances(row.seriesInstanceUID);
      status(`reading ${instances.length} instance(s)…`);
      // Every row is TRIED, including the absolutely-stored ones: when the user granted the
      // directory above the database, the tail of an absolute path lands in the sibling dicom
      // tree and the file is right there. Only what actually fails is reported.
      const buffers: ArrayBuffer[] = [];
      const unreachable: InstanceRow[] = [];
      for (const instance of instances) {
        const bytes = await database.readInstance(instance.sopInstanceUID);
        if (!bytes) {
          unreachable.push(instance);
          continue;
        }
        buffers.push(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
      }
      const elsewhere = unreachable.length;
      if (!buffers.length) {
        const kinds = [...new Set(unreachable.map((i) => i.location.kind))];
        status(
          `${row.seriesDescription || row.seriesInstanceUID}: none of its ${instances.length} ` +
            `instance(s) could be read` +
            (kinds.includes("absolute")
              ? ` - they are stored by absolute path, outside this directory. Try opening the ` +
                `folder ABOVE the database, the one that also holds the dicom tree.`
              : kinds.includes("url")
              ? ` - they are stored as URLs, which needs a network fetch this panel does not do yet`
              : ""),
        );
        return;
      }
      const parsed = await parseInstances(buffers);
      if (!parsed.length) {
        status(
          `${row.modality} series: nothing with image pixels in it. A SEG, SR or presentation ` +
            `state needs its own reader (MRCOM-PLAN.md M6).`,
        );
        return;
      }
      const groups = groupSeries(parsed);
      if (groups.length > 1) {
        status(`${groups.length} orientations in this series; opening the largest`);
      }
      const group = groups.sort((a, b) => b.instances.length - a.instances.length)[0];
      const volume = reconstructSeries(group.instances);
      const loaded = await loadVolumeIntoScene(opts.live, opts.store, volume, {
        name: row.seriesDescription || row.modality || "DICOM",
      });
      // What makes reference mode verifiable later: without it, a resolver can re-reconstruct the
      // series but cannot say whether the archive still holds the pixels the scene was made over.
      const digest = await voxelDigest(volume.data as VoxelArray);

      // The provenance that makes hybrid mode possible: the image's bulk came from these
      // instances, so a bundle can reference them rather than carry hundreds of megabytes.
      // Instance order is the RECONSTRUCTION's order, which is what a reader has to replay.
      const sorted = group.instances.map((i) => i.sopInstanceUID).filter((u): u is string => !!u);
      opts.live.write({
        op: "patch",
        id: loaded.imageId,
        path: "#/dicom",
        value: {
          kind: "dicom-series",
          studyInstanceUID: row.studyInstanceUID,
          seriesInstanceUID: row.seriesInstanceUID,
          frameOfReferenceUID: row.frameOfReferenceUID ?? undefined,
          instances: sorted,
          recon: {
            reader: "mrcom/dicom-series/1",
            dims: volume.dims,
            ijkToRAS: volume.ijkToRAS,
            dtype: volume.dtype,
            rescale: "applied",
            voxelDigest: digest,
          },
          retrieve: [{ scheme: "local-study", database: database.describe() }],
        },
      });

      addLoadedSeries({
        seriesInstanceUID: row.seriesInstanceUID,
        studyInstanceUID: row.studyInstanceUID,
        modality: row.modality,
        description: row.seriesDescription,
        sopClassUID: undefined,
        instances: buffers,
        sopInstanceUIDs: sorted,
        imageId: loaded.imageId,
      });
      opts.onLoaded?.({ imageId: loaded.imageId, dims: volume.dims, ijkToRAS: volume.ijkToRAS });
      status(
        `${volume.name}: ${volume.dims.join("x")} voxels from ${group.instances.length} instance(s)` +
          (elsewhere ? `; ${elsewhere} instance(s) could not be read` : ""),
      );
    } catch (error) {
      status(`could not open the series: ${(error as Error).message}`);
    } finally {
      busy = false;
      render();
    }
  }

  /** Open every series of a study that holds images, which is what "open the study" means. */
  async function openStudy(uid: string): Promise<void> {
    const database = session.database;
    if (!database || busy) return;
    const rows = await database.series(uid);
    // SEG, SR, PR and the rest need their own readers (MRCOM-PLAN.md M6); say so rather than
    // open nothing and look broken.
    const images = rows.filter((r) => !NON_IMAGE_MODALITIES.has(r.modality.toUpperCase()));
    const skipped = rows.length - images.length;
    if (!images.length) {
      status(`${uid}: no image series in it (${rows.map((r) => r.modality).join(", ")})`);
      return;
    }
    for (const row of images) await openSeries(row);
    status(
      `opened ${images.length} series` +
        (skipped ? `; skipped ${skipped} non-image series (SEG, SR and the like need M6)` : ""),
    );
  }

  function render(): void {
    if (!root) return;
    const open = !!session.database;
    const list = root.querySelector(".mrcom-db-body") as HTMLElement;
    if (!open) {
      list.innerHTML =
        `<p class="sl-hint">No database open. Pick the folder that holds <code>ctkDICOM.sql</code>, ` +
        `or the folder above it - in Slicer the path is shown by the DICOM module under ` +
        `"DICOM database settings".</p>`;
      return;
    }
    const rows = (items: string[]) => items.join("") || `<p class="sl-hint">nothing here</p>`;
    list.innerHTML = `
      <h3>Patients</h3>
      <div class="mrcom-rows">${
      rows(patients.map((p) => `
        <button class="mrcom-row${p.patientUID === patientUID ? " sel" : ""}" data-patient="${escape(p.patientUID)}">
          <span class="mrcom-row-main">${escape(p.displayedName || p.patientID)}</span>
          <span class="mrcom-row-sub">${escape(p.patientID)}${
        p.studyCount !== null ? ` &middot; ${p.studyCount} stud${p.studyCount === 1 ? "y" : "ies"}` : ""
      }</span>
        </button>`))
    }</div>
      ${
      patientUID
        ? `<h3>Studies</h3><div class="mrcom-rows">${
          rows(studies.map((s) => `
          <button class="mrcom-row${s.studyInstanceUID === studyUID ? " sel" : ""}" data-study="${escape(s.studyInstanceUID)}">
            <span class="mrcom-row-main">${escape(s.studyDescription || "(no description)")}</span>
            <span class="mrcom-row-sub">${escape(showDate(s.studyDate))}${
            s.modalitiesInStudy.length ? ` &middot; ${escape(s.modalitiesInStudy.join(", "))}` : ""
          }${s.seriesCount !== null ? ` &middot; ${s.seriesCount} series` : ""}</span>
          </button>`))
        }</div>${
          studies.length
            ? `<div class="sl-row"><button data-open-study="${escape(studyUID || (studies[0]?.studyInstanceUID ?? ""))}"${
              busy || !studyUID ? " disabled" : ""
            }>Open every image series of this study</button></div>`
            : ""
        }</div>`
        : ""
    }
      ${
      studyUID
        ? `<h3>Series</h3><div class="mrcom-rows">${
          rows(series.map((s) => `
          <button class="mrcom-row" data-series="${escape(s.seriesInstanceUID)}"${busy ? " disabled" : ""}>
            <span class="mrcom-badge">${escape(s.modality || "?")}</span>
            <span class="mrcom-row-main">${escape(s.seriesDescription || "(no description)")}</span>
            <span class="mrcom-row-sub">${
            s.instanceCount !== null ? `${s.instanceCount} image(s)` : ""
          }${s.displayedSize ? ` &middot; ${escape(s.displayedSize)}` : ""}${
            s.seriesNumber !== null ? ` &middot; #${s.seriesNumber}` : ""
          }</span>
          </button>`))
        }</div>`
        : ""
    }
      ${
      session.loaded.length
        ? `<h3>Loaded</h3><ul class="sl-list">${
          session.loaded.map((s) =>
            `<li>${escape(s.description || s.seriesInstanceUID)} <span class="sl-hint">${
              escape(s.modality ?? "")
            } &middot; ${s.instances.length} instance(s)</span></li>`
          ).join("")
        }</ul>`
        : ""
    }`;
  }

  shell.registerPanel({
    id: "dicomdb",
    title: "DICOM Database",
    order: 2,
    mount(el) {
      root = el;
      el.innerHTML = `
        <h2>DICOM Database</h2>
        <p class="sl-hint">Browse the database 3D Slicer keeps, and open a series. Read only:
          nothing here modifies <code>ctkDICOM.sql</code>. Pick the database folder, or the one
          <b>above</b> it &mdash; which is what reaches a <code>dicom</code> tree stored beside it.</p>
        <div class="sl-row">
          <button class="sl-primary" data-act="pick">Open database&hellip;</button>
          <button data-act="reload">Reload</button>
        </div>
        <div class="mrcom-db-body"></div>`;
      (el.querySelector('[data-act="pick"]') as HTMLButtonElement)
        .addEventListener("click", () => void openPicker());
      (el.querySelector('[data-act="reload"]') as HTMLButtonElement)
        .addEventListener("click", () => {
          if (session.directory) void open(session.directory);
        });
      el.addEventListener("click", (event) => {
        const target = (event.target as HTMLElement).closest("button") as HTMLElement | null;
        if (!target) return;
        if (target.dataset.patient) void choosePatient(target.dataset.patient);
        else if (target.dataset.openStudy) void openStudy(target.dataset.openStudy);
        else if (target.dataset.study) void chooseStudy(target.dataset.study);
        else if (target.dataset.series) {
          const row = series.find((s) => s.seriesInstanceUID === target.dataset.series);
          if (row) void openSeries(row);
        }
      });
      onSessionChange(render);
      render();
    },
    onShow: render,
  });

  // ?db=<url>: a database published over HTTP, with ?dbwrite=1 to allow saving back by PUT. Also
  // the T3 harness's way in, since CDP cannot click a directory picker - and the only way in at all
  // for a browser with no File System Access (Firefox, Safari).
  //
  // Done at REGISTRATION, not in mount(): a panel mounts only when it is first shown, so a page
  // opened on another panel would never have acted on ?db=.
  {
    const params = new URLSearchParams(location.search);
    const url = params.get("db");
    if (url) {
      void shell.showPanel("dicomdb");
      void open(httpDatabaseDirectory(url, { write: params.get("dbwrite") === "1" }));
    }
  }

  // Hooks, so the browser harness can drive the whole flow (the load-panel.ts precedent).
  Object.assign(globalThis, {
    __openDicomDatabase: (url: string, write = false) =>
      open(httpDatabaseDirectory(url, { write })),
    __dicomDatabaseInfo: () => {
      const database = session.database;
      return database
        ? {
          describe: database.describe(),
          schema: database.schemaVersion(),
          supported: database.isSupportedSchema(),
          tagCache: database.hasTagCache(),
          writable: !!session.directory && isWritable(session.directory),
        }
        : null;
    },
    __dicomPatients: () => session.database?.patients() ?? Promise.resolve([]),
    __dicomStudies: (uid?: string) => session.database?.studies(uid) ?? Promise.resolve([]),
    __dicomSeries: (uid?: string) => session.database?.series(uid) ?? Promise.resolve([]),
    __dicomInstances: (uid: string) => session.database?.instances(uid) ?? Promise.resolve([]),
    __openDicomStudy: async (studyInstanceUID: string) => {
      await openStudy(studyInstanceUID);
      return session.loaded.map((s) => ({ seriesInstanceUID: s.seriesInstanceUID, imageId: s.imageId }));
    },
    __openDicomSeries: async (seriesInstanceUID: string) => {
      const database = session.database;
      if (!database) throw new Error("no database open");
      const all = await database.series();
      const row = all.find((s) => s.seriesInstanceUID === seriesInstanceUID);
      if (!row) throw new Error(`no series ${seriesInstanceUID} in ${database.describe()}`);
      await openSeries(row);
      const loaded = session.loaded.find((s) => s.seriesInstanceUID === seriesInstanceUID);
      return loaded ? { imageId: loaded.imageId, instances: loaded.instances.length } : null;
    },
    __loadedSeries: () =>
      session.loaded.map((s) => ({
        seriesInstanceUID: s.seriesInstanceUID,
        studyInstanceUID: s.studyInstanceUID,
        modality: s.modality,
        description: s.description,
        imageId: s.imageId,
        instances: s.instances.length,
      })),
  });
}
