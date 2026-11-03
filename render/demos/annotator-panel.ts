// "Annotator" panel: who is doing this work, and under what protocol.
//
// Ground truth collected by several experts has to carry its own provenance, and nobody can
// reconstruct it afterwards. So it is asked for once, kept on this machine, and stamped onto every
// object a save writes - as standard DICOM attributes, which is what survives de-identification
// (logic/dicom/annotator.ts).
//
// Identity is sticky; the subject is not. Who you are and which protocol you are working under
// stay between sessions; the subject identifier belongs to the case in front of you, so it is
// kept separately and is easy to change.
import type { AppShell } from "./app-shell.ts";
import {
  type Annotator,
  type Cohort,
  formatPersonName,
  type Provenance,
  provenanceGaps,
} from "../../logic/dicom/annotator.ts";
import { telemetry } from "../../logic/telemetry.ts";

const KEY = "sl.annotator";

interface Stored {
  family?: string;
  given?: string;
  middle?: string;
  suffix?: string;
  orcid?: string;
  institution?: string;
  department?: string;
  role?: string;
  sponsor?: string;
  protocolId?: string;
  protocolName?: string;
  siteId?: string;
  subjectId?: string;
  timePointId?: string;
}

let stored: Stored = {};
try {
  stored = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Stored;
} catch {
  stored = {}; // private mode, or someone edited it by hand
}

const save = () => {
  // The session record carries the same identity as the written objects, so a telemetry report and
  // a SEG from one sitting cannot disagree about who did the work.
  telemetry().provenance = currentProvenance();
  try {
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch {
    // nothing to do: the session still works, it just will not be remembered
  }
};

// A remembered identity reaches the record without waiting for an edit: an expert who typed their
// details last week should not come out anonymous in today's session.
telemetry().provenance = currentProvenance();

/** What the writers want, built from what was typed. */
export function currentProvenance(producerVersion = "0"): Provenance {
  const annotator: Annotator = {
    name: formatPersonName({
      family: stored.family,
      given: stored.given,
      middle: stored.middle,
      suffix: stored.suffix,
    }),
    ...(stored.orcid ? { orcid: stored.orcid } : {}),
    ...(stored.institution ? { institution: stored.institution } : {}),
    ...(stored.department ? { department: stored.department } : {}),
    ...(stored.role ? { role: stored.role } : {}),
  };
  const cohort: Cohort = {
    ...(stored.sponsor ? { sponsor: stored.sponsor } : {}),
    ...(stored.protocolId ? { protocolId: stored.protocolId } : {}),
    ...(stored.protocolName ? { protocolName: stored.protocolName } : {}),
    ...(stored.siteId ? { siteId: stored.siteId } : {}),
    ...(stored.subjectId ? { subjectId: stored.subjectId } : {}),
    ...(stored.timePointId ? { timePointId: stored.timePointId } : {}),
  };
  return {
    ...(annotator.name ? { annotator } : {}),
    ...(Object.keys(cohort).length ? { cohort } : {}),
    producer: { name: "SlicerLive", version: producerVersion },
  };
}

/** Whether enough has been entered to publish. Advisory: a save is never blocked by paperwork. */
export function provenanceIsComplete(): boolean {
  return provenanceGaps(currentProvenance()).length === 0;
}

const FIELDS: { key: keyof Stored; label: string; hint?: string; width?: string }[] = [
  { key: "family", label: "Family name" },
  { key: "given", label: "Given name" },
  { key: "middle", label: "Middle" },
  { key: "suffix", label: "Degree", hint: "MD, PhD — kept out of the name itself" },
  { key: "orcid", label: "ORCID", hint: "0000-0002-1825-0097", width: "100%" },
  { key: "institution", label: "Institution", width: "100%" },
  { key: "department", label: "Department" },
  { key: "role", label: "Role", hint: "Radiologist, Resident…" },
];

const COHORT_FIELDS: { key: keyof Stored; label: string; hint?: string }[] = [
  { key: "protocolId", label: "Protocol / cohort", hint: "LNQ-2026, PanTS…" },
  { key: "protocolName", label: "Protocol name" },
  { key: "sponsor", label: "Sponsor" },
  { key: "siteId", label: "Site" },
  { key: "timePointId", label: "Time point", hint: "baseline, follow-up…" },
];

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function registerAnnotatorPanel(shell: AppShell, opts: { onStatus?: (s: string) => void } = {}): void {
  let root: HTMLElement | null = null;

  const field = (f: { key: keyof Stored; label: string; hint?: string; width?: string }) =>
    `<label class="sl-field" style="${f.width ? `flex:1 1 ${f.width}` : ""}">
       <span>${escape(f.label)}</span>
       <input data-k="${f.key}" value="${escape(String(stored[f.key] ?? ""))}"
              placeholder="${escape(f.hint ?? "")}">
     </label>`;

  function render() {
    if (!root) return;
    const gaps = provenanceGaps(currentProvenance());
    const name = currentProvenance().annotator?.name;
    root.innerHTML = `
      <h2>Annotator</h2>
      <p class="sl-hint">Recorded on every segmentation and scene this machine saves, in the
        standard DICOM attributes a reader already looks in — so the work can be attributed
        without anyone keeping a list.</p>
      <h3>You</h3>
      <div class="sl-row sl-wrap">${FIELDS.map(field).join("")}</div>
      <h3>Study</h3>
      <div class="sl-row sl-wrap">${COHORT_FIELDS.map(field).join("")}</div>
      <h3>This case</h3>
      <div class="sl-row sl-wrap">${
      field({ key: "subjectId", label: "Subject ID", hint: "the study's own id, not the patient's" })
    }</div>
      <div class="sl-callout">${
      gaps.length
        ? `Missing for publication: ${escape(gaps.join("; "))}`
        : `Complete — saves are attributed to <b>${escape(name ?? "")}</b>.`
    }</div>`;
    for (const input of root.querySelectorAll<HTMLInputElement>("input[data-k]")) {
      input.addEventListener("change", () => {
        const key = input.dataset.k as keyof Stored;
        const value = input.value.trim();
        if (value) stored[key] = value;
        else delete stored[key];
        save();
        opts.onStatus?.(
          provenanceIsComplete() ? "annotator: complete" : "annotator: saved, still incomplete",
        );
        render();
      });
    }
  }

  shell.registerPanel({
    id: "annotator",
    title: "Annotator",
    order: 3,
    mount(el) {
      root = el;
      render();
    },
    onShow: render,
  });

  Object.assign(globalThis, {
    __provenance: () => currentProvenance(),
    __setProvenance: (values: Stored) => {
      stored = { ...stored, ...values };
      save();
      render();
      return currentProvenance();
    },
    __provenanceGaps: () => provenanceGaps(currentProvenance()),
  });
}
