// What the DICOM database panel and the MRCOM save panel both need to know: which database is
// open, and which series have been loaded from it.
//
// It is a module-level object rather than a parameter thread because the two panels are registered
// independently and the user drives them in either order. Everything in it is also reachable from
// `window.__mrcom` so the T3 harness can drive the flow without clicking (render/demos/mrcom-browser.ts).

import type { CtkDicomDatabase } from "../../logic/dicomdb/ctk.ts";
import type { DatabaseDirectory } from "../../logic/dicomdb/directory.ts";
import type { SourceSeries } from "../../logic/mrcom/save-scene.ts";

/** A series loaded into the scene, with the bytes a SEG and a bundle need to reference it. */
export interface LoadedSeries extends SourceSeries {
  studyInstanceUID?: string;
  modality?: string;
  description?: string;
  /** The image node the reconstruction became. */
  imageId: string;
}

export interface DicomDbSession {
  database: CtkDicomDatabase | null;
  directory: DatabaseDirectory | null;
  /** Series loaded in this session, newest last. */
  loaded: LoadedSeries[];
  /** Called when the database or the loaded set changes, so a panel can redraw. */
  listeners: Set<() => void>;
}

export const session: DicomDbSession = {
  database: null,
  directory: null,
  loaded: [],
  listeners: new Set(),
};

export function notifySession(): void {
  for (const fn of session.listeners) {
    try {
      fn();
    } catch (error) {
      // A panel that throws while redrawing must not stop the others from being told.
      console.warn("[mrcom] session listener failed", error);
    }
  }
}

export function onSessionChange(fn: () => void): () => void {
  session.listeners.add(fn);
  return () => session.listeners.delete(fn);
}

export function setDatabase(
  database: CtkDicomDatabase | null,
  directory: DatabaseDirectory | null,
): void {
  session.database = database;
  session.directory = directory;
  // A different database means the loaded series no longer have a source to reference.
  session.loaded = [];
  notifySession();
}

export function addLoadedSeries(series: LoadedSeries): void {
  session.loaded = [...session.loaded.filter((s) =>
    s.seriesInstanceUID !== series.seriesInstanceUID
  ), series];
  notifySession();
}
