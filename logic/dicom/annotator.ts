// Who made this annotation, in the attributes DICOM already has for it.
//
// Ground truth collected by several experts has to carry its own provenance, because nobody can
// reconstruct afterwards who outlined what, under which protocol, with which version of the tool.
// Everything a paper would need to report is recorded at the moment of the save.
//
// All of it goes in STANDARD attributes, not the MRCOM private block. That is not tidiness: a
// conformant de-identifier removes private blocks by default (PS3.15 Annex E), so provenance kept
// there would silently vanish from exactly the datasets that get shared. The private block carries
// the scene; the standard attributes carry who made it.
//
//   ContentCreatorName (0070,0084)                     the annotator
//   ContentCreatorIdentificationCodeSequence (0070,0086)  their ORCID, institution, department
//   InstitutionName (0008,0080) / InstitutionalDepartmentName (0008,1040)
//   OperatorsName (0008,1070)                          who drove the tool, when that differs
//   ContributingEquipmentSequence (0018,A001)          the software, with its version and purpose
//   the Clinical Trial modules (0012,xxxx)             the cohort: protocol, site, subject, time point
//
// An ORCID does not fit CodeValue (SH, 16 characters), so it goes in URNCodeValue (0008,0120),
// which is a UR and is what the standard added for identifiers of exactly this shape.

/** A person who made or supervised an annotation. */
export interface Annotator {
  /**
   * DICOM PN: `Family^Given^Middle^Prefix^Suffix`. `formatPersonName` builds one from parts, and
   * a plain string is accepted as-is for a caller that already has one.
   */
  name: string;
  /** Bare `0000-0002-1825-0097` or the full URL; recorded as a URN. */
  orcid?: string;
  institution?: string;
  department?: string;
  /** "Radiologist", "Resident", "Medical physicist" - free text, shown to a reader. */
  role?: string;
  /** Who operated the software, when that is not the person responsible for the content. */
  operator?: string;
}

/** The cohort an annotation belongs to, for a challenge or a study. */
export interface Cohort {
  sponsor?: string;
  protocolId?: string;
  protocolName?: string;
  siteId?: string;
  siteName?: string;
  /** The de-identified subject identifier used by the study, NOT the patient's own ID. */
  subjectId?: string;
  timePointId?: string;
  timePointDescription?: string;
}

/** The software that produced the object. */
export interface Producer {
  name: string;
  version?: string;
  manufacturer?: string;
}

export interface Provenance {
  annotator?: Annotator;
  cohort?: Cohort;
  producer?: Producer;
  /** Free text describing what was done, e.g. "Manual outline of involved nodes, 2 passes". */
  description?: string;
}

const ORCID_RE = /^(?:https?:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i;

/** The ORCID as the URN a reader can resolve, or null when it is not a well-formed ORCID. */
export function orcidUrn(value: string | undefined): string | null {
  const match = ORCID_RE.exec((value ?? "").trim());
  return match ? `https://orcid.org/${match[1].toUpperCase()}` : null;
}

/**
 * A DICOM PN from parts.
 *
 * Credentials belong in the SUFFIX component, which is what PN has for them - putting "Jane Doe,
 * MD" in one string makes the degree part of the surname for anything that parses the name.
 *
 * @param parts the name components
 * @returns a PN value, with trailing empty components trimmed
 */
export function formatPersonName(parts: {
  family?: string;
  given?: string;
  middle?: string;
  prefix?: string;
  /** "MD", "PhD", "MD, PhD" - the degree, not part of the name. */
  suffix?: string;
}): string {
  const clean = (v?: string) => (v ?? "").replace(/[\\^=]/g, " ").trim();
  const components = [parts.family, parts.given, parts.middle, parts.prefix, parts.suffix].map(clean);
  while (components.length && components[components.length - 1] === "") components.pop();
  return components.join("^");
}

/** One item of ContentCreatorIdentificationCodeSequence: the Person Identification macro. */
function personIdentification(annotator: Annotator): Record<string, unknown> | null {
  const item: Record<string, unknown> = {};
  const urn = orcidUrn(annotator.orcid);
  if (urn) {
    // CodeValue is SH/16 and an ORCID does not fit; URNCodeValue (0008,0120) is the home the
    // standard added for identifiers like this. CodeMeaning carries what a human should see.
    item.PersonIdentificationCodeSequence = [{
      URNCodeValue: urn,
      CodingSchemeDesignator: "ORCID",
      CodeMeaning: annotator.name,
    }];
  }
  if (annotator.institution) item.InstitutionName = annotator.institution;
  if (annotator.department) item.InstitutionalDepartmentName = annotator.department;
  // The macro requires one of the identification sequence or the institution; with neither there
  // is nothing to say and the sequence is better left out than written empty.
  if (!item.PersonIdentificationCodeSequence && !item.InstitutionName) return null;
  if (!item.PersonIdentificationCodeSequence) {
    item.PersonIdentificationCodeSequence = [{
      CodeValue: "121008",
      CodingSchemeDesignator: "DCM",
      CodeMeaning: "Person Observer Name",
    }];
  }
  return item;
}

/**
 * The attributes to merge into a derived object.
 *
 * Returned as a plain naturalized bag rather than applied, so the SEG writer, the bundle writer
 * and any future object all stamp the same thing and none of them has to know the tag numbers.
 *
 * @param provenance who, which cohort, which software
 * @returns naturalized DICOM attributes; only what was supplied
 */
export function provenanceAttributes(provenance: Provenance): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const { annotator, cohort, producer, description } = provenance;

  if (annotator?.name) {
    out.ContentCreatorName = annotator.name;
    const identification = personIdentification(annotator);
    if (identification) out.ContentCreatorIdentificationCodeSequence = [identification];
    if (annotator.institution) out.InstitutionName = annotator.institution;
    if (annotator.department) out.InstitutionalDepartmentName = annotator.department;
    if (annotator.operator) out.OperatorsName = annotator.operator;
  }

  if (cohort) {
    if (cohort.sponsor) out.ClinicalTrialSponsorName = cohort.sponsor;
    if (cohort.protocolId) out.ClinicalTrialProtocolID = cohort.protocolId;
    if (cohort.protocolName) out.ClinicalTrialProtocolName = cohort.protocolName;
    if (cohort.siteId) out.ClinicalTrialSiteID = cohort.siteId;
    if (cohort.siteName) out.ClinicalTrialSiteName = cohort.siteName;
    if (cohort.subjectId) out.ClinicalTrialSubjectID = cohort.subjectId;
    if (cohort.timePointId) out.ClinicalTrialTimePointID = cohort.timePointId;
    if (cohort.timePointDescription) {
      out.ClinicalTrialTimePointDescription = cohort.timePointDescription;
    }
  }

  if (producer?.name) {
    // The General Equipment module says what wrote the file; ContributingEquipmentSequence says
    // what took part in making its content, which is the honest place for an annotation tool.
    out.ContributingEquipmentSequence = [{
      PurposeOfReferenceCodeSequence: [{
        CodeValue: "109101",
        CodingSchemeDesignator: "DCM",
        CodeMeaning: "Acquisition Equipment",
      }],
      Manufacturer: producer.manufacturer ?? producer.name,
      ManufacturerModelName: producer.name,
      SoftwareVersions: producer.version ?? "",
      ContributionDateTime: dicomDateTime(),
      ContributionDescription: description ?? "Annotation authored interactively",
    }];
  } else if (description) {
    out.ContributionDescription = description;
  }

  return out;
}

/** A DT in local time, matching how the rest of MRCOM writes dates. */
function dicomDateTime(at: Date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const minutes = -at.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}` +
    `${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}` +
    `${sign}${p(Math.floor(Math.abs(minutes) / 60))}${p(Math.abs(minutes) % 60)}`;
}

/**
 * What is missing before this annotation could be published.
 *
 * Advisory, not enforcement: a save must never be blocked by paperwork. The UI shows it so the
 * gap is noticed on the first annotation rather than on the hundredth.
 *
 * @param provenance what has been collected
 * @returns human-readable gaps, empty when nothing is missing
 */
export function provenanceGaps(provenance: Provenance): string[] {
  const gaps: string[] = [];
  const { annotator, cohort } = provenance;
  if (!annotator?.name) gaps.push("no annotator name");
  else if (!annotator.name.includes("^")) {
    gaps.push("the annotator name is not in DICOM's Family^Given form, so it cannot be parsed");
  }
  if (annotator && !orcidUrn(annotator.orcid)) {
    gaps.push(
      annotator.orcid
        ? `"${annotator.orcid}" is not a well-formed ORCID`
        : "no ORCID, which is what identifies an annotator across institutions",
    );
  }
  if (!annotator?.institution) gaps.push("no institution");
  if (!cohort?.protocolId) gaps.push("no protocol or cohort identifier");
  return gaps;
}
