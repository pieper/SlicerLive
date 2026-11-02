// T1: annotation provenance, in standard DICOM attributes.
import { assert, assertEquals } from "../../mrson/assert.ts";
import {
  formatPersonName,
  orcidUrn,
  type Provenance,
  provenanceAttributes,
  provenanceGaps,
} from "./annotator.ts";

Deno.test("a degree goes in the PN suffix, not glued onto the surname", () => {
  // "Jane Doe, MD" in one string makes the degree part of the name for anything that parses PN.
  assertEquals(
    formatPersonName({ family: "Doe", given: "Jane", suffix: "MD, PhD" }),
    "Doe^Jane^^^MD, PhD",
  );
  assertEquals(formatPersonName({ family: "Doe", given: "Jane" }), "Doe^Jane");
  assertEquals(formatPersonName({ family: "Cher" }), "Cher");
  // the PN delimiters cannot appear inside a component
  assertEquals(formatPersonName({ family: "Van^Dyke", given: "A=B\\C" }), "Van Dyke^A B C");
});

Deno.test("an ORCID is normalised to its resolvable URN, or rejected", () => {
  assertEquals(orcidUrn("0000-0002-1825-0097"), "https://orcid.org/0000-0002-1825-0097");
  assertEquals(orcidUrn("https://orcid.org/0000-0002-1825-0097"), "https://orcid.org/0000-0002-1825-0097");
  assertEquals(orcidUrn("0000-0002-1694-233X"), "https://orcid.org/0000-0002-1694-233X");
  assertEquals(orcidUrn("0000-0002-1694-233x"), "https://orcid.org/0000-0002-1694-233X");
  assertEquals(orcidUrn("not an orcid"), null);
  assertEquals(orcidUrn(undefined), null);
});

Deno.test("the annotator lands in the attributes a reader already looks in", () => {
  const attributes = provenanceAttributes({
    annotator: {
      name: formatPersonName({ family: "Doe", given: "Jane", suffix: "MD" }),
      orcid: "0000-0002-1825-0097",
      institution: "Brigham and Women's Hospital",
      department: "Radiology",
      operator: "Smith^Alex",
    },
  });
  assertEquals(attributes.ContentCreatorName, "Doe^Jane^^^MD");
  assertEquals(attributes.InstitutionName, "Brigham and Women's Hospital");
  assertEquals(attributes.InstitutionalDepartmentName, "Radiology");
  assertEquals(attributes.OperatorsName, "Smith^Alex");

  const identification = (attributes.ContentCreatorIdentificationCodeSequence as Record<string, unknown>[])[0];
  const person = (identification.PersonIdentificationCodeSequence as Record<string, unknown>[])[0];
  // An ORCID is 19 characters and CodeValue is SH/16, so it has to be a URNCodeValue.
  assertEquals(person.URNCodeValue, "https://orcid.org/0000-0002-1825-0097");
  assertEquals(person.CodeValue, undefined);
  assertEquals(person.CodingSchemeDesignator, "ORCID");
});

Deno.test("an annotator with an institution but no ORCID still identifies", () => {
  const attributes = provenanceAttributes({
    annotator: { name: "Doe^Jane", institution: "BWH" },
  });
  const identification = (attributes.ContentCreatorIdentificationCodeSequence as Record<string, unknown>[])[0];
  assertEquals(identification.InstitutionName, "BWH");
  // the macro needs the sequence, so a standard code stands in for the missing identifier
  const person = (identification.PersonIdentificationCodeSequence as Record<string, unknown>[])[0];
  assertEquals(person.CodingSchemeDesignator, "DCM");
});

Deno.test("an annotator with nothing but a name writes no empty sequence", () => {
  const attributes = provenanceAttributes({ annotator: { name: "Doe^Jane" } });
  assertEquals(attributes.ContentCreatorName, "Doe^Jane");
  assertEquals(attributes.ContentCreatorIdentificationCodeSequence, undefined);
});

Deno.test("the cohort goes in the Clinical Trial modules, where a challenge dataset expects it", () => {
  const attributes = provenanceAttributes({
    cohort: {
      sponsor: "NCI",
      protocolId: "LNQ-2026",
      protocolName: "Lymph Node Quantification",
      siteId: "BWH",
      subjectId: "LNQ-0042",
      timePointId: "baseline",
    },
  });
  assertEquals(attributes.ClinicalTrialSponsorName, "NCI");
  assertEquals(attributes.ClinicalTrialProtocolID, "LNQ-2026");
  assertEquals(attributes.ClinicalTrialSiteID, "BWH");
  // the study's own subject id, which is NOT the patient id
  assertEquals(attributes.ClinicalTrialSubjectID, "LNQ-0042");
  assertEquals(attributes.ClinicalTrialTimePointID, "baseline");
});

Deno.test("the software is contributing equipment, with when and what it did", () => {
  const attributes = provenanceAttributes({
    producer: { name: "SlicerLive", version: "1.2.3" },
    description: "Manual outline, 2 passes",
  });
  const equipment = (attributes.ContributingEquipmentSequence as Record<string, unknown>[])[0];
  assertEquals(equipment.ManufacturerModelName, "SlicerLive");
  assertEquals(equipment.SoftwareVersions, "1.2.3");
  assertEquals(equipment.ContributionDescription, "Manual outline, 2 passes");
  assert(
    /^\d{14}[+-]\d{4}$/.test(String(equipment.ContributionDateTime)),
    `a DT with the UTC offset, got ${equipment.ContributionDateTime}`,
  );
});

Deno.test("nothing supplied writes nothing", () => {
  assertEquals(Object.keys(provenanceAttributes({})).length, 0);
});

Deno.test("the gaps are the things a paper would be missing", () => {
  assertEquals(provenanceGaps({}).includes("no annotator name"), true);

  const partial: Provenance = { annotator: { name: "Jane Doe" } };
  const gaps = provenanceGaps(partial);
  assert(gaps.some((g) => g.includes("Family^Given")), gaps.join(" | "));
  assert(gaps.some((g) => g.includes("no ORCID")), gaps.join(" | "));
  assert(gaps.some((g) => g.includes("no institution")), gaps.join(" | "));
  assert(gaps.some((g) => g.includes("protocol")), gaps.join(" | "));

  const complete: Provenance = {
    annotator: {
      name: "Doe^Jane^^^MD",
      orcid: "0000-0002-1825-0097",
      institution: "BWH",
    },
    cohort: { protocolId: "LNQ-2026" },
  };
  assertEquals(provenanceGaps(complete), []);

  // a malformed ORCID is called out rather than silently dropped
  assert(
    provenanceGaps({ ...complete, annotator: { ...complete.annotator!, orcid: "0000-xxxx" } })
      .some((g) => g.includes("not a well-formed ORCID")),
  );
});
