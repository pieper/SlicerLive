# MRCOM — plan, status and how to pick it up

Status: **in progress, revised 2026-12-25.** This is the working plan for MRCOM, kept in the
repository so anyone joining the work can start from it rather than from a conversation.

Read this first, then [`MRCOM-SCENE-BUNDLE.md`](MRCOM-SCENE-BUNDLE.md) for the format itself.

> **What changed in the 2026-10-31 revision.** Bulk no longer lives in the private block by default.
> Binary segmentations are written as **DICOM SEG** objects and triangle meshes as **Surface
> Segmentation** objects; the private block carries the scene's non-bulk state. Encapsulated
> STL/OBJ is dropped entirely. A scene save now produces a **derived series**. The database work is
> reordered: File System Access to a real `ctkDICOMDatabase` comes first, then a TypeScript-native
> mirror of the same schema and API. §3 and §6 are the new parts; §4 lists what this invalidates.

> **What changed in the 2026-11-23 revision.** Albula retired `ctkDICOM.sql` on 2026-11-12 for a
> catalog of its own, `albula.sqlite`, so §6.2's claim that `denoDatabaseDirectory()` covers Albula
> no longer holds. The `DicomDatabase` **interface**, not the CTK schema, is now the contract (§2,
> §6.2, §9.1). Ron's 2026-11-20 write-up of Albula's databases is mined in the new **§6.6**: Label
> Map Segmentation (task 14d), a conformance bar for every writer (§2, tasks 22–23), and the catalog
> rules M4 adopts. §9.7–9.9 are new. Nothing neuro-specific comes across.

> **What changed in the 2026-12-25 revision.** The `idc` instance source and the real IDC round trip
> (task 19) are done, which closes §9.4. The dcmjs loader moved to `logic/dicom/dcmjs.ts`, below
> `logic/mrcom/`, so the DICOM writers no longer import upward. Everything that waits on Ron or
> Michael — the Albula backend (§9.1), duckn (§9.7), Albula's scene objects (§9.8) — is **off the
> critical path**: nothing here is scheduled behind it. Task 22 and the §9.6 questions are **on
> hold**. Next are task 23, then 14d.

---

## 1. What this is, in one paragraph

**MRCOM** (*Medical Reality Communications*) is the DICOM binding of **mrson**, SlicerLive's scene
format. Saving a scene produces a **derived series** of ordinary DICOM instances: a Secondary
Capture carrying the scene's non-bulk state in a private block (with the screenshot as its pixel
data, so any viewer shows a picture), plus a standard **SEG** per binary segmentation and a standard
**Surface Segmentation** per mesh. Source images are referenced, never copied.

The point is that lossless scene exchange rides the installed base — a VNA, a DIMSE network or a
dicomWeb server moves these without knowing anything about mrson — and that everything with a
standard DICOM representation *gets* one, so other software can use the results rather than seeing
an opaque blob. It supersedes 3D Slicer's `SlicerDataBundle` (an `.mrb` zip in private group
`0xCADB`), whose weaknesses are catalogued in [`MRCOM-SCENE-BUNDLE.md`](MRCOM-SCENE-BUNDLE.md) §9.

[`MRSON-LIVESCENE.md`](MRSON-LIVESCENE.md) §1b named this binding and marked it P6, unbuilt. This is
that work.

---

## 2. Decisions already taken

Do not re-litigate these without a reason; each cost some analysis.

| | |
|---|---|
| **Carrier** | One Secondary Capture per scene save. Screenshot as uncompressed RGB pixel data. The scene's **non-bulk** state in an MRCOM private block. |
| **Bulk** | **Standard DICOM objects wherever one exists** (§3): SEG for binary segmentations, Surface Segmentation for meshes, the source image series referenced. The private block is the fallback for bulk with no standard representation. |
| **Encapsulated STL/OBJ/MTL** | **Rejected.** Not flexible enough: an opaque document with no segment identity, no coded terminology, no per-surface colour or display state, and no frame of reference. Surface Segmentation carries all of it. |
| **A scene save is a derived series, one per modality** | New instances go in new series derived from the source, never into a source series. `Modality` is series-level, so an `OT` series carries the Secondary Capture and a `SEG` series carries the Segmentation and Surface Segmentation instances (§3.4). |
| **Scope now: DICOM-in** | The path being built is *scenes authored over DICOM*, where the source instances exist. Bulk with no DICOM origin goes in **private tags** (§3.5). Exporting a non-DICOM volume *to* DICOM so it can be referenced properly is a real and standard-conformant future direction, not this milestone (§3.6). |
| **Private group / creator** | `0x4D43` ("MC"), creator `"MRCOM.MRSON.1"`. Checked unclaimed against dcmjs, DCMTK (2836 entries, no `4Dxx` at all) and GDCM (only `4d4d`, its own test group). **The creator is the identity; the block number is never assumed.** |
| **Digests** | Bare lowercase hex, algorithm declared once. `"sha256-"` + 64 hex is 71 characters and `LO` is 64 — it would be silently truncated. |
| **Reference is render-lossless, not byte-lossless** | Chunk hashes cannot be reproduced bit-for-bit across versions, so a reader reconstructs, **verifies** against a recorded `voxelDigest`, re-chunks, and rewrites the descriptor with honest hashes. |
| **Resolution is pluggable** | A resolver registry keyed on a hint's `scheme`: `local-study`, `s3`, **`idc`** (REST and MCP paths), `wado-rs`. Credentialed clouds are a new file plus one registration. **Credentials are never written into a bundle.** |
| **DICOM database** | **The `DicomDatabase` interface is the contract, not any one schema** (revised 2026-11-23). Backends: a real `ctkDICOMDatabase`, read-only, over File System Access, Deno or HTTP (built, §6.2); Albula's `albula.sqlite`, read-only (M3); a TypeScript-native catalog (M4). |
| **Conformance bar** | Adopted from Albula (Ron's decision of 2026-11-15) on 2026-11-23: every object a SlicerLive writer produces is **read by GDCM, DCMTK and dcm2niix, and passes `dciodvfy`**. Tasks 22–23. |
| **Slicer plugin** | pydicom, not the `dcmdump`/`dump2dcm`/`img2dcm` chain. |
| **Nothing in `logic/mrcom/` touches the DOM** | So Deno and headless callers work. The screenshot is an injected raw-pixel buffer, never a canvas grab. Enforced by `logic/mrcom/no-dom.test.ts`. |

---

## 3. Where bulk lives

This is the part that changed, and the rest of the design follows from it.

### 3.1 The rule

**Anything with a standard DICOM representation gets one.** Only what has none goes in the private
block.

| mrson | DICOM | How |
|---|---|---|
| `image` bulk | the source series | **referenced** — never copied. The archive already holds it |
| `segmentation` bulk (binary labelmap) | **Segmentation** `1.2.840.10008.5.1.4.1.1.66.4` | a **new SEG instance** in the derived series, referenced from the scene |
| `mesh` (points / triangles / normals) | **Surface Segmentation** `1.2.840.10008.5.1.4.1.1.66.5` | a **new Surface Segmentation instance** in the derived series, referenced |
| `markup` measurements and annotations | SR TID 1500 / GSPS | **deferred** (M6); carried in mrson for now |
| everything else — camera, view, slice, layout, transforms, transfer functions, colour tables, display state, segment editor state, selection | *no standard representation* | the **mrson in the private block** |

So the private block's payload is now mostly small: scene state, not voxels. That is the intended
shape. `EMBED` becomes a fallback for a self-contained single file or for bulk that cannot be written
as a standard object (§3.5), not the normal case.

### 3.2 Why, rather than embedding

A segmentation embedded as a zarr labelmap in a private tag is readable by exactly one program. The
same segmentation written as a SEG is readable by OHIF, MITK, 3D Slicer, dcmqi and any PACS that
knows the IOD, *and* carries its coded terminology, recommended display colour and algorithm
identification in attributes those tools already understand. The same argument holds for a mesh and
Surface Segmentation. MRCOM's job is to put a scene on the installed base; hiding its substance in a
private block would defeat that.

### 3.3 Why Surface Segmentation and not Encapsulated STL/OBJ

Encapsulated STL/OBJ/MTL is a *document* — an opaque file in a DICOM wrapper. It has no segment
identity, no coded terminology, no per-surface colour, no display state, and its geometry sits in
whatever space the file used rather than a declared frame of reference. Surface Segmentation has
`SurfaceSequence` with per-surface points, normals and primitives, `SegmentSequence` with
terminology and `RecommendedDisplayCIELabValue`, an algorithm identification sequence, and a
`FrameOfReferenceUID`. It is the right object, and the mrson mesh blobs map onto it almost directly:

| mrson | Surface Segmentation |
|---|---|
| `points` (float32 xyz) | `PointCoordinatesData` (0066,0016), **OF** |
| `triangles` (uint32) | `TrianglePointIndexList` (0066,0023) **OW**, or `LongTrianglePointIndexList` (0066,0041) **OL** — see §3.5 |
| `normals` (float32) | `VectorCoordinateData` (0066,0021) in `SurfacePointsNormalsSequence`, **OF** |
| segment name, colour, terminology | `SegmentSequence`, `RecommendedDisplayCIELabValue` |

DICOM triangle indices are **1-based**; mrson's are 0-based, so the writer offsets them.

### 3.4 A scene save is a derived series

New instances never go into a source series. Each scene save creates new series under the **source
study**, all tied together so they are discoverable as one unit.

**One derived series per modality per save.** `Modality` is a series-level attribute, and a
Secondary Capture is `OT` while both Segmentation and Surface Segmentation are `SEG` — so one literal
series cannot hold all of them without mixing modalities, which readers handle badly:

```
Study (the source study)
├── Series  CT        the source images                    (referenced, untouched)
├── Series  OT  NEW   1 instance   the MRCOM Secondary Capture: mrson + screenshot
└── Series  SEG NEW   n instances  the SEG and Surface Segmentation objects
```

What ties them together, in standard attributes so a provenance index never needs the private block:

- every new instance shares the source `StudyInstanceUID`;
- the SC's `ReferencedSeriesSequence` lists **the source series first** (normatively the primary
  parent) and then the new SEG series;
- each new instance carries the same `DerivationDescription` and `DerivationCodeSequence`;
- each new instance also carries the save's `MRCOMBundleUID` in an MRCOM private block, as a
  convenience — but the standard attributes above are authoritative, because de-identification
  removes private attributes by default.

### 3.5 When a standard object is not possible

Three cases, all real, all with a fallback rather than a failure:

1. **A SEG needs the source instances, not just their UIDs.** A conformant SEG carries
   `PerFrameFunctionalGroupsSequence` with per-frame `ImagePositionPatient`, and dcmjs's
   `Segmentation` derivation reads them from the actual source datasets. If a scene's segmentation
   sits on a volume that came from NRRD, or from DICOM the writer no longer holds, there is nothing
   to derive from — so that segmentation is **embedded** instead. §3.6 is the better answer, later.
2. **A mesh over 65 535 points needs the `OL` VR, which dcmjs does not support.**
   `TrianglePointIndexList` is `OW`, so 16-bit indices cap a surface at 65 535 points.
   `LongTrianglePointIndexList` is `OL` in the current standard — and dcmjs has no `OL` at all
   (`VRinstances` has only `OB`, `OD`, `OF`, `OW`), while its dictionary still lists (0066,0041) as
   the pre-CP `UL`/`3-3n`. Albula's surface-nets output is **6 million vertices**, so this is not
   hypothetical. Options, in order of preference: add `OL` to dcmjs (§5, a clean sixth PR); split a
   large mesh across several `SurfaceSequence` items under the cap, re-indexing each; embed.
3. **A surface needs a `FrameOfReferenceUID`.** mrson meshes are in RAS world. If the scene derives
   from a DICOM series the frame comes from it; otherwise one has to be minted, and a minted frame
   is not interoperable with anything. Mint it and say so in the manifest — or, later, §3.6.

The manifest records which path each piece of bulk took, so a reader never has to guess.

### 3.6 Future: export a non-DICOM volume *to* DICOM, then reference it

Flagged for later, not this milestone, but it is the clean answer to both §3.5 case 1 and case 3 and
it should shape the interfaces now rather than being bolted on.

Today a segmentation drawn on a volume that came from NRRD has to be embedded, because there are no
source instances to derive a SEG from and no frame of reference for a surface to live in. The fix is
to **create** them: write the volume itself as DICOM first, and then the SEG or Surface Segmentation
references it by `FrameOfReferenceUID` like any other derived object. The scene stops having a
non-DICOM hole in it.

**Multi-frame Secondary Capture genuinely supports per-frame position, and has for years.** An
earlier draft of this plan asserted the opposite and was wrong. Checked against PS3.3 2026d, with the
provenance traced through two change proposals:

- **CP 600** added the Pixel Measures, Plane Position (Patient) and Plane Orientation (Patient)
  functional group macros and the Frame of Reference module to the **multi-frame Grayscale and True
  Color SC** objects. Its stated motivation, quoted from CP-2330's rationale, was "use cases that
  generate information as a result of processing that is not modality specific and often contains
  color information, but which to be useful requires preservation of spatial location information in
  a 3D patient-relative coordinate system." A release diff confirms the capability was already in
  PS3.3 **2023a**, so this is long-standing, not new.
- **CP-2330** (David Clunie, submitted 2023-07-26, final text 2024-03-24) then did the *single-frame*
  case: it added **Image Plane** and **Frame of Reference** to the single-frame SC IOD, because "it
  has become common practice to use a Standard Extended form of the traditional single frame
  Secondary Capture SOP Class in a similar manner to the CP 600 approach, particularly for those
  applications that create **very large individual image frames (e.g., of photographic size)**." It
  also removed the note deprecating single-frame SC, "since it has proven impractical to actually
  retire" it. So CP-2330 blessed existing practice rather than inventing a mechanism.

What PS3.3 2026d says now:

- The IOD module tables for **Multi-frame Grayscale Byte** (`…7.2`), **Grayscale Word** (`…7.3`) and
  **True Color** (`…7.4`) each include **Multi-frame Functional Groups** (C.7.6.16), usage **`U`**.
- The permitted functional group macros are exactly three — **Pixel Measures**, **Plane Position
  (Patient)** and **Plane Orientation (Patient)** — each usage `C`, with interlocking conditions
  ("Required if ‹either of the other two› Macros Present"). So they are **all-three-or-none**:
  optional as a set, mandatory as a set once you start.
- Those macros may appear in **`PerFrameFunctionalGroupsSequence` (5200,9230)**, not only in the
  shared sequence — C.7.6.16 sanctions either placement and the SC tables impose no restriction. So
  **per-frame `ImagePositionPatient` is available.**
- Each of the three IODs also gained a **Frame of Reference** IE, usage `C`: *"Required if Pixel
  Measures or Plane Position (Patient) or Plane Orientation (Patient) Functional Group Macros
  Present"* — which is precisely the `FrameOfReferenceUID` a SEG or Surface needs to reference.

The practical encoding for a regularly sampled volume: **Plane Orientation + Pixel Measures in
`SharedFunctionalGroupsSequence`, Plane Position per frame.** A single functional group may not
appear in both sequences.

Two caveats worth knowing before relying on it:

- **Multi-frame Single Bit SC (`…7.1`) has none of this** — no Multi-frame Functional Groups module,
  no macro table, no Frame of Reference IE. Do not plan on geometry there.
- **The standard does not *compel* the position values.** Multi-frame SC has no `FrameType` and no
  `VolumetricProperties`, and its SOP classes are not in the UID lists those generic conditions name
  — so every one of `ImagePositionPatient`, `ImageOrientationPatient`, `PixelSpacing` and
  `SliceThickness` falls through to *"May be present otherwise"*. The IOD table still forces all
  three macros to travel together once one is present, but nothing makes the values non-empty.
  Populate them all; just do not expect the conditional machinery to catch a writer that does not.

So the two export targets are:

- **Modality known** → a **Legacy Converted Enhanced** instance: CT `1.2.840.10008.5.1.4.1.1.2.2`,
  MR `…4.4`, PET `…128.1`. Designed for exactly this conversion, with `FrameType` and
  `VolumetricProperties` so the conditional machinery *does* bite, and dcmjs already names the CT and
  MR classes.
- **Modality unknown** → a **multi-frame Secondary Capture**, `…7.3` for 16-bit grayscale or `…7.4`
  for colour (neither is named in dcmjs's `sopClassNamesByUID`, so use the literal), with the three
  macros as above. This is standard-conformant, not a workaround.

Either way, single-frame SC also carries geometry at the top level: per CP-2330, Table A.8-1 now has
**Image Plane** (usage `U`) and **Frame of Reference** (usage `C`, *"Required if Image Position
(Patient) (0020,0032) or Image Orientation (Patient) (0020,0037) are present"*). That covers the
single-slice case with no functional groups at all. Note the CP chose *not* to make Frame of
Reference conditional on Image Plane, because doing so "might invalidate some existing Standard
Extended SOP Class uses" — a reminder that these IODs are full of files written before the standard
caught up.

> One stale-prose hazard, since it will mislead anyone reading the standard alongside this: A.8.1.2
> still says *"The Frame of Reference IE is not a component of this IOD"* while Table A.8-1 now lists
> it, and the multi-frame E-R sections (e.g. A.8.3.2) still describe "only the Image IE below the
> Series IE". **The module tables are the normative list**; the surrounding prose was not updated.

What this would change elsewhere: `logic/dicom/` grows a volume writer, §3.5's fallbacks become rare
rather than routine, and the manifest gains a way to say "this source instance was minted by us, not
acquired" — which matters for provenance, since a reader should not mistake a converted NRRD for an
acquisition.

---

## 4. Status

### Done and green

Tasks 1–13, 15 and 16 of §7, plus the **proof of concept** (§4a) and the `logic/dicomdb/` adapter
the plan put at M3/M4. The hermetic tier passes; `logic/`, `mrson/` and the new demo files are
lint-clean; 276 hermetic tests, plus one T3 browser test that drives the whole flow.

- **[`MRCOM-SCENE-BUNDLE.md`](MRCOM-SCENE-BUNDLE.md)** — the format spec.
- **[`../mrson/`](../mrson/)** — the schema `MRSON-LIVESCENE.md` cited at a repo that never existed,
  plus `validate.ts`, a stdlib-only `validate.py`, and conformance + TS/Python parity tests over
  **real producer output**. [`../mrson/README.md`](../mrson/README.md) records **eight
  doc-versus-code divergences** the schema work adjudicated.
- **`render/vendor/dcmjs/`** — the vendored ESM + UMD builds (§5), with both loaders repointed.
- **`logic/bytes.ts`** — the blob-channel helpers, with the zlib-wrapper commitment tested.
- **`logic/bulk.ts`** — `blobRefs()` and `bulkSources()`, moved out of
  `render/sessions/session-store.ts` so `logic/mrcom/` stays DOM-free. `blobRefs()` now walks mesh
  `normals` and any `blobs` map; it did not, so a mesh's normals were reachable in a scene and
  silently absent from every export.
- **`logic/mrcom/format.ts`** — a typed view of `mrson/schema/mrcom.schema.json`.
- **`logic/mrcom/vr.ts`** — the VR guard for the ctkDICOM-index trap (§6.4).
- **`logic/mrcom/sc-pixels.ts`** — raw pixels in, Image Pixel module out, box-filter downscale,
  placeholder for when capture fails.
- **`logic/mrcom/write.ts`**, **`read.ts`**, **`load.ts`** — the writer, the reader (prefix-read
  peek, digest verification that **refuses** rather than warns, typed-length slicing, stripped-bundle
  reporting), and a non-destructive merge.
- **`logic/mrcom/no-dom.test.ts`** — enforces the contract §6.1 depends on.
- **`logic/readers/synthetic-dicom.ts`** — shared fixtures, tied to the validated geometry oracle.
- **`logic/dicom/segmentation.ts`** — writes a conformant **SEG** (task 14a). Built on dcmjs's own
  `derivations.Segmentation` over a `Normalizer` multiframe. Frame order is never assumed: each
  frame is matched to a labelmap slice through its `ImagePositionPatient` and the reconstruction's
  `ijkToRAS`, and the match is *verified* against the position that `ijkToRAS` predicts for voxel
  `(0, 0, k)`. For the validated fixture the Normalizer emits frames **descending** in z while
  `reconstructSeries` sorts ascending, so anything that indexed instead of mapping would write the
  segmentation upside down.
- **`logic/dicomdb/`** — the **ctkDICOMDatabase read adapter** (M3/M4, brought forward because the
  proof of concept needs it): a pure-TypeScript read-only SQLite reader (`sqlite.ts`), one directory
  interface with four backends (`directory.ts`: File System Access, Deno, HTTP with Range requests,
  memory), and the patient/study/series/instance surface with CTK's `Displayed*` columns and
  `ColumnDisplayProperties` (`ctk.ts`). Read only, deliberately — see §4a.
- **`logic/mrcom/save-scene.ts`** — a scene save: one derived SEG series, one Secondary Capture in
  its own OT series, and a `README.txt` naming the Import step.
- **`render/capture.ts`** — task 16, the only DOM piece.

### 4a. The proof of concept, and what it proved

**`render/demos/mrcom.html`** (`mrcom-browser.ts` + `dicomdb-panel.ts` + `mrcom-panel.ts`): browse
the ctkDICOMDatabase Slicer keeps, open a series, segment it with SlicerLive's segment editor, and
save the scene back as DICOM. Two ways into a database, because only one of them gets a user
gesture: a File System Access directory picker, or `?db=<url>` for one served over HTTP (with
`?dbwrite=1` to save back by PUT — which is also the only route for Firefox and Safari, neither of
which has a directory picker).

To try it:

```
deno run -A logic/dicomdb/fixtures/make-live-fixture.ts /tmp/demo-db   # a throwaway database
deno run -A npm:esbuild@0.21.5 render/demos/mrcom-browser.ts --bundle --format=esm \
  --outfile=render/demos/mrcom.js
python3 -m http.server 8130 --directory render/demos                   # then open mrcom.html
```

**Verified in a running Slicer 5.12.4 with no MRCOM plugin installed**, which is the claim that
matters:

| | |
|---|---|
| Import of a saved folder | one patient, one study, **three series** — the source CT, the derived SEG, the OT bundle |
| The segmentation | exported labelmap is **voxel-for-voxel** the labelmap that was painted, at the right slices, both segments named and coloured |
| The bundle | loads as an ordinary RGB secondary capture showing the screenshot — the regression SlicerDataBundle could never claim, since its export never entered the database at all |
| A copy-import into ctkDICOMDatabase | leaves the file **byte-identical**, `fileValue(f, "4d43,0010")` returns `MRCOM.MRSON.1` (the cheap detection M2 relies on), and the copy reads back through `logic/mrcom/read.ts` with the same nodes, blobs and screenshot |

Two things came out of that verification that are **not** MRCOM bugs, and both were chased to the
bottom. Neither is fixed here; §4b records where they actually live.

### 4b. Two conformance findings from the Slicer verification

**1. `PixelSpacing` order — an ITK bug, reachable from Slicer's defaults.**

PS3.3 [10.7.1.3](https://dicom.nema.org/medical/dicom/current/output/chtml/part03/sect_10.7.html)
is explicit and leaves nothing to interpret:

> The first Value is the row spacing in mm, that is the spacing between the centers of adjacent
> rows, or vertical spacing. The second Value is the column spacing in mm, that is the spacing
> between the centers of adjacent columns, or horizontal spacing.

So `PixelSpacing[1]` belongs to the COLUMN (x, fastest-varying) axis. Every library that was
checked gets this right — except one, and the exception is the one Slicer can reach:

| | verdict | where |
|---|---|---|
| GDCM | correct | `gdcmImageHelper.cxx` — `sp.push_back(at.GetValue(1)); sp.push_back(at.GetValue(0))`, and an explicit `std::swap(sp[0], sp[1])` on the main path |
| DCMTK | correct | `dcmimgle/libsrc/diimage.cc` — `PixelHeight` ← value 1, `PixelWidth` ← value 2 |
| dcmqi | correct | `Itk2DicomConverter.cpp` — writes `spacing[1] \ spacing[0]` from ITK |
| highdicom | correct | `spatial.py` — names them `spacing_between_rows` / `spacing_between_columns` and pairs each with the right index direction |
| nibabel | correct | `nicom/dicomwrappers.py` — `np.fliplr(iop)` with `voxel_sizes = (ps[0], ps[1], zs)` |
| dcmjs | correct | `adapters/VTKjs/Segmentation.js`, with the NB comment saying why |
| SlicerLive | correct | `logic/readers/dicom-series.ts` and `render/vendor/idc_tools/dicom-volume.js` |
| pydicom | no geometry in the library; its **`examples/image_processing/reslice.py`** gets all three aspect ratios wrong (two use the wrong element, one is inverted) |
| **ITK, DCMTK backend** | **WRONG** | `Modules/IO/DCMTK/src/itkDCMTKFileReader.cxx` |

`DCMTKFileReader::GetSpacing()` does the swap correctly:

```cpp
spacing[0] = _spacing[1];   // x gets the column spacing - right
spacing[1] = _spacing[0];
```

...and then undoes it. When it cannot find all three spacings it falls through to the end of the
function and overwrites what it already had:

```cpp
// not all (or no) spacing values could be found.
spacing[0] = _spacing[0];   // the swap is gone
spacing[1] = _spacing[1];
spacing[2] = _spacing[2];
return EXIT_FAILURE;
```

The missing value is almost always `SpacingBetweenSlices (0018,0088)`, which a plain single-frame
CT or MR series does not carry. `itkDCMTKImageIO` ignores the `EXIT_FAILURE` and uses the spacing.
Measured in Slicer 5.12.4 on a series with `Rows 4`, `Columns 8`, `PixelSpacing [1, 3]` (correct
IJK spacing is `[3, 1, …]`):

| reader approach | without (0018,0088) | with (0018,0088) |
|---|---|---|
| DCMTK | `[1, 3, 2]` **swapped** | `[3, 1, 2]` correct |
| GDCM / Archetype | `[3, 1, 2]` correct | `[3, 1, 2]` correct |

It is reachable from the shipped defaults: Slicer's default reader approach is *GDCM with DCMTK
fallback*, so any series GDCM declines silently loads with its in-plane axes swapped. It is
invisible for square pixels, which is why it has survived.

**2. CIELab — dcmjs is right; Slicer's bundled DCMTK is behind.**

DICOM encodes CIELab like the ICC PCS, whose reference white is **D50** (PS3.3 C.10.7.1.1), not
sRGB's D65. DCMTK corrected its conversion in
[88105877](https://github.com/DCMTK/dcmtk/commit/88105877) ("Aligned CIELab conversion with the ICC
PCS (D50)", 2026-09-18), and dcmjs ported that in
[#598](https://github.com/dcmjs-org/dcmjs/pull/598) (2026-10-13) — which is in the vendored build
here. So a segment colour written by MRCOM is correct, and a Slicer older than the DCMTK fix decodes
it with the pre-fix D65 maths. Decoding what dcmjs wrote for RGB `[0.3, 0.5, 0.9]` both ways settles
it exactly:

| | result |
|---|---|
| D50 + Bradford (fixed DCMTK, dcmjs) | `[0.3, 0.5, 0.9]` — what was written |
| D65, no adaptation (pre-fix) | `[0.075, 0.51, 0.898]` |
| what Slicer 5.12.4 displayed | `[0.075, 0.51, 0.898]` |

Nothing to do in MRCOM or dcmjs; the shift disappears when Slicer picks up a DCMTK newer than
2026-09-18.

### Next

- ~~**14** reference resolution~~ **done.** `logic/mrcom/{voxels,resolvers,resolve}.ts` and
  `logic/mrcom/sources/{local-study,wado-rs,s3,mcp}.ts`. A bundle's referenced images are fetched,
  re-reconstructed, verified against the recorded `voxelDigest`, re-chunked with honest hashes and
  patched into the scene before it reaches the renderer. Proven end to end in the browser test:
  save a reference-mode bundle, reopen it, resolve all its sources out of the ctk database.
- ~~**14a** `logic/idc/index-api.ts`~~ — **superseded and done**: `logic/idc/sql.ts` is the
  extraction, and `logic/mrcom/sources/idc.ts` is the fifth source (§9.4).
- **14b** `logic/dicom/surface-segmentation.ts` — **blocked**, see §9.3.
- **14c** rework `write.ts` to return a set of instances — **probably unnecessary now**, see §9.5.
- ~~**16–17** `render/capture.ts` and the UI panel~~ **done**.
- ~~**18** browser round trip~~ **done** — and it now covers reference resolution, not just a save.
- ~~**19** the real IDC round trip~~ **done**, `SL_NET`-gated, at the unit tier rather than in the
  browser: `logic/mrcom/sources/idc.net.test.ts` resolves a reference-mode scene over a public
  RIDER Lung CT series to its recorded `voxelDigest` with nothing but the registry and `fetch`.
- ~~**20** external validation~~ **done**: `tools/mrcom_check.py` re-checks a bundle with pydicom,
  including recomputing `voxelDigest` in Python so the two languages cannot drift. It reports the
  pre-fix defects on an old bundle and exits 0 on a current one. The `dcmdump` recipe and the
  unmodified-Slicer import are done for the synthetic case (§4a).
- ~~**21** CI~~ **done** — the MRCOM and dicomdb entry points are in the workflow's `deno check`
  list. `resolve.ts` is excluded for the same reason the GPU modules are: it reaches
  `volumeToZarr` and the DICOM reader, which pull `render/bake.ts` and `render/nrrd.ts` into the
  type graph. Its tests run in the unit tier.
- **M2** the Slicer plugin, growing out of `tools/mrcom_check.py`.
- **Added 2026-11-23, from Albula's database write-up (§6.6):** **23** the conformance bar in CI,
  which is next; **14d** Label Map Segmentation, after §9.9 picks a transfer syntax. **22** the SEG
  writer's VR guard is small and a real gap, and is **on hold** with §9.6. The **Albula backend**
  (M3) is off the critical path (§9.1).

---

## 5. The dcmjs dependency — read before touching it

MRCOM needs write-path support that dcmjs did not have. That work is **five open PRs** in
`dcmjs-org/dcmjs`, all passing `build`, `lint-and-format`, `test (22)` and `test (24)`:

| PR | What |
|---|---|
| [#622](https://github.com/dcmjs-org/dcmjs/pull/622) | Explicit VR Big Endian byte order for binary value fields, plus the `ParsedUnknownValue` UN re-read fix |
| [#624](https://github.com/dcmjs-org/dcmjs/pull/624) | test only: a DS round trip through write and read |
| [#625](https://github.com/dcmjs-org/dcmjs/pull/625) | `registerTag` → `nameMap`; a registered tag could be read but never written |
| [#626](https://github.com/dcmjs-org/dcmjs/pull/626) | `privateBlock.js` + `DicomDict#privateBlock()` — PS3.5 §7.8.1 reservation, found **by creator, never by block** |
| [#627](https://github.com/dcmjs-org/dcmjs/pull/627) | `derivations/SecondaryCapture.js` |

**`origin/mrcom-integration`** in that repo is `master` + all five, merged. 29 suites / 397 tests.
**SlicerLive vendors a build from that branch** rather than waiting for upstream merge.

> **These PRs are under review and must not be amended, rebased or force-pushed** without the
> maintainer's say-so — dcmjs is in production use elsewhere. Treat `mrcom-integration` as read-only
> input. If MRCOM needs a further dcmjs change, raise it rather than committing it.

### A likely sixth PR: the `OL` value representation

§3.5 case 2. dcmjs's `VRinstances` has only `OB`, `OD`, `OF` and `OW`, so `OL` (Other Long, 32-bit)
and `OV` are unsupported, and `LongTrianglePointIndexList` cannot be written at all. Its dictionary
also still lists (0066,0041) as `UL`/`3-3n`, which is the pre-CP definition; the current standard
says `OL`/`1`. Both are small, well-scoped changes, and #622 already added the
`binaryVRWordWidths` table that an `OL: 4` entry belongs in. **Raise it; do not land it unilaterally.**

### Integration gotchas

- The private block must be written on the **`DicomDict`** — after `datasetToDict()` denaturalizes —
  not on the naturalized dataset. Private tags are not in `nameMap` unless their names are registered
  first (which is what #625 enables).
- An odd-length `OB` comes back **one byte longer**, with a trailing pad: DICOM value fields are even
  length. Hence an explicit typed length per payload, and a reader that slices to it.
- Do **not** inherit a reference instance's file meta. `datasetToDict` keeps whatever
  `TransferSyntaxUID` it finds, so an implicit-VR reference silently yields implicit-VR output. #627
  pins it; anything else building a dataset from a reference must do the same.
- `DerivedDataset#derive()` inherits a **fixed** attribute list that does **not** include
  `StudyDescription`. Do not rely on it; assert the context you mean.
- `PixelData`'s dictionary VR is `"ox"`, so declare it via `_vrMap` — `OB` for 8-bit samples, `OW`
  for 16-bit. Otherwise dcmjs logs and guesses.
- Surface Segmentation's SOP class UID is **not** in `sopClassNamesByUID`; use the literal
  `1.2.840.10008.5.1.4.1.1.66.5`. All its *attributes* are in the dictionary, so a dataset can be
  built by name.

---

## 6. For SlicerAlbula

[SlicerAlbula](https://github.com/rkikinis/SlicerAlbula) is the first external consumer: the aim is
that MRCOM bundles replace `.albula` folders for sharing a scene.

> **Assume Albula will have to rebase onto `pieper/SlicerLive` main, and that it will need fixes to
> adapt to SlicerLive and MRCOM.** Its checkout is ahead (it has `algorithms/surface-nets.ts`,
> `docs/GREASED-LIGHTNING.md`, a `DENO_VERSION` pin and a `node:sqlite` desktop server), and MRCOM is
> landing on main. Plan for the rebase and the adaptation rather than designing around the
> divergence. M1 is still deliberately confined to new files plus docs, to keep it cheap.

> **Albula's database is no longer a `ctkDICOMDatabase` (since 2026-11-12).** It retired
> `ctkDICOM.sql` for its own `albula.sqlite` and kept only CTK's file layout
> (`dicom/<md5(Study)[:8]>/<md5(Series)[:8]>/<md5(SOP)>.dcm`). `logic/dicomdb/ctk.ts` cannot read
> it, and Slicer opens one only by re-importing its `dicom/` folder. Source: Ron Kikinis, *Albula's
> DICOM databases: how they are organized*, 2026-11-20, written for David Clunie. §6.6 lists what
> SlicerLive takes from it.

### What MRCOM gives Albula

A scene save is a **derived series of ordinary DICOM instances**. It goes into an Albula database the
way any other instances do, Slicer opens them, a PACS stores them, a viewer that knows nothing about
mrson still shows the screenshot — and the segmentations and surfaces are **standard objects other
software can use**, not an opaque blob. In reference mode a scene over a public IDC study is tens of
kilobytes that reloads from the public buckets with no credentials.

### 6.1 Bulk: Surface Segmentation, and what to do about size

Per §3: **use Surface Segmentation for mesh bulk unless it is really technically impossible**, and
put the non-bulk display state in the Secondary Capture's mrson.

The one thing that *is* close to impossible today is Albula's own scale. Surface-nets on
`ts:total` produced **6 061 448 vertices and 12 121 372 triangles**; `TrianglePointIndexList` is
`OW`, which caps a surface at 65 535 points, and the `OL` path dcmjs would need does not exist
(§3.5 case 2, §5). So for Albula specifically:

1. **Raise the `OL` PR** — it is the real fix and it is small.
2. Until then, either split a large mesh across `SurfaceSequence` items under the cap (legal,
   re-indexed, ugly) or embed that mesh and record it in the manifest.
3. Decimated or per-structure meshes are usually well under the cap, so this bites on whole-body
   output rather than on everything.

### 6.2 The ctkDICOMDatabase, in the order it is wanted

**Built** — `logic/dicomdb/`, brought forward from M3/M4 because the proof of concept needed it.
What shipped differs from the plan in one way worth knowing about: **no WASM SQLite**.
`logic/dicomdb/sqlite.ts` is a ~400-line pure-TypeScript read-only reader (table b-trees, overflow
pages, serial types, rowid aliasing), which means no 1.5 MB binary to fetch or vendor, no VFS to
reach a File System Access file, and nothing to compile. Only full scans of eight small tables are
needed. It is tested against databases **SQLite itself wrote** — a reader tested against bytes it
also produced proves nothing.

`logic/dicomdb/directory.ts` is the one interface, with four backends: a granted File System Access
handle, a path in Deno (which is Albula's case — §9 question 1 answers itself), an HTTP base read
with Range requests, and memory. The FSA types are described **structurally** rather than imported,
so `logic/` stays importable from Deno; `logic/dicomdb/no-dom.test.ts` keeps that true.

Read-only on the database file, so Slicer stays the only writer and the `Displayed*` columns, the
tag cache and `ColumnDisplayProperties` can never be left inconsistent. A directory may still be
*written to* — `isWritable()` — but only for new files beside the database (§6.3). Verified layout:

```
<dbdir>/ctkDICOM.sql            SchemaInfo.Version = '0.8.1'
<dbdir>/ctkDICOMTagCache.sql    TagCache(SOPInstanceUID, Tag, Value)  — tags upper-cased
<dbdir>/dicom/<study>/<series>/<instance>.dcm
<dbdir>/thumbs/<study>/<series>/<instance>.png
```

**Resolve instances by reading `Images.Filename`**, which is a path relative to the database
directory (`ctkDICOMDatabase::fileForInstance` → `ctk::absolutePathFromInternal`) — never by
reconstructing paths. `UseShortStoragePath` **defaults to true**, so the hashed layout is the normal
case. Two limitations to surface rather than discover: `Images.Filename` may be **absolute** (files
indexed in place, outside the granted handle) and `Images.URL` needs its own path.

Both limitations are surfaced rather than discovered: `InstanceLocation` is
`relative | absolute | url | none`, a series' `DisplayedCount` can therefore legitimately disagree
with its `Images` row count, and the committed fixture contains one of each so a reader that drops
them fails a test.

**Still to do — a TypeScript-native mirror of the same schema and API**, for SlicerLive when there
is no external filesystem: same tables, same column names, the same `DicomDatabase` interface,
backed by OPFS/IndexedDB instead of a SQLite file. The interface (`ctk.ts`'s `DicomDatabase`) is now
the deliverable it conforms to. A **conformance test should run the same query set against both
backends and compare**, the way `mrson/validate-parity.test.ts` pins the TypeScript and Python
validators to each other.

**Albula needs a backend of its own** (corrected 2026-11-23). This paragraph used to say that
`denoDatabaseDirectory()` covered Albula; that stopped being true when Albula retired
`ctkDICOM.sql`. `denoDatabaseDirectory()` still gives the directory access, but the catalog is now
`albula.sqlite`, a different schema (§6.6). It becomes a third backend behind the same
`DicomDatabase` interface, read with the existing pure-TS SQLite reader — `logic/dicomdb/albula.ts`,
milestone M3. Albula's code is not public, so this starts with the schema from Ron. Its `meta`
table carries a format number; the backend checks it and refuses a format it does not know rather
than misreading one. Its paths are all relative to the database folder (none of 59,461 catalogue
rows is absolute), so the `relative` case of `InstanceLocation` covers it.

### 6.3 Additive only, and lineage in standard attributes

A writer emits **new instances in a new derived series** (§3.4); it never rewrites a source
instance, never modifies an existing series, and never touches a database schema. Producing the bytes
and inserting them are separate steps.

`ReferencedSeriesSequence` **item 0 is normatively the primary parent**, with
`ReferencedInstanceSequence` for instance granularity and
`DerivationDescription`/`DerivationCodeSequence` for the kind. So a provenance index like Albula's
`provenance.sqlite` can record a save's parent **without parsing the private block** — which matters
because conformant de-identification removes private attributes by default (PS3.15 Annex E). A bundle
is recoverable-or-absent, never silently corrupt: a reader that finds the reference sequences but no
MRCOM creator reports a *stripped* bundle.

This is the same discipline Albula's `DICOMProvenance` module already uses for its SEG and Basic Text
SR objects, so the two should fit together rather than compete.

### 6.4 Two traps honoured in the writer, both learned from Albula

- **Never feed ctkDICOMDatabase *index* values into DICOM tags.** The index stores display
  concatenations and reformatted values that violate VR limits — a 68-character `StudyDescription`
  against `LO`'s 64, an ISO-format birth date against `DA`'s 8 digits. Composite context comes from
  the **reference series' real tags**, and every coercion is reported to the caller rather than
  silently truncated (`logic/mrcom/vr.ts`).
- **Do not assume explicit VR** when reading a reference instance. Implicit-VR-LE series exist, and
  the output must stay Explicit VR LE regardless (§5).

### 6.5 What Albula would need to do

- Consume `logic/mrcom/*` from SlicerLive (DOM-free, importable from the Deno server) plus the
  vendored **ESM** dcmjs build.
- Supply a screenshot as raw pixels (`{rgba|rgb, width, height}`) — a WKWebView frame grab, or none,
  in which case the writer synthesizes a placeholder rather than failing.
- Supply **the source instances**, not just their UIDs, for any segmentation that should become a
  SEG (§3.5 case 1). Albula has them in its own database, so this is a lookup rather than a problem.
- Write the resulting instances with `Deno.writeFile`, then index them additively.

### 6.6 Taken from Albula's database design (2026-11-23)

Source: Ron's 2026-11-20 write-up (§6, top), a description of Albula's code plus a read-only survey
of its six databases. Albula is neuro-heavy; only what is general came across.

**Adopted:**

| What | Albula's rule | Where it lands |
|---|---|---|
| **Label Map Segmentation** | Writes `1.2.840.10008.5.1.4.1.1.66.7`. Deflated, its three largest hold 418 MB of pixel data each in files of 3.1–3.8 MB. | task 14d; transfer syntax open, §9.9 |
| **Conformance bar** | GDCM, DCMTK and dcm2niix read the object; `dciodvfy` passes it. | §2, tasks 22–23 |
| **Rebuildable vs kept** | Every catalogue column is marked as copied from a DICOM header (rebuildable from the files) or kept (in no header, so it must be backed up). | M4 |
| **Maintenance check** | Integrity; every catalogued file is on disk and every DICOM file on disk is catalogued; every series has a valid working copy; every provenance record points at a series held. Repairs derived data by itself; anything that would touch DICOM files or kept records is **reported for a person**, never done. | M4 |
| **Import** | Skip any SOP Instance UID already held; copy the file unchanged and never rewrite a stored file; one transaction per series, removing that series' copied files if it fails. A scan that is only looked at gets a scratch working copy, never a catalogue row. | M4 |
| **Working-copy validity** | A per-series derived volume stays valid while its source fingerprint (file count, total size, newest mtime, a digest of every file's name, size and mtime) **and the converter's version number** are unchanged. | M4 |
| **Per-slice source** | A derived volume records, slice by slice, the SOP Instance UID and frame number it came from. | M4; SEG referencing and `voxelDigest` re-reconstruction both need it |
| **Header hygiene** | Derived data and the catalogue hold a header view by keyword. Private and binary elements stay in the files; vendor facts a reader needs come out as named fields. | M4, M5 — the same lesson as SlicerRad's IndexedDB quota failure on huge private elements |
| **Private-attribute survey** | Per series, up to eight files spread over it; records each private block (group, creator) and its elements. | M4; generalizes M2's `examineFiles` check for `4d43,0010` |
| **Scenes are roots** | A move or delete keeps any series a remaining scene still uses. | M4, M5 — reference mode makes a deleted source a silently broken scene |
| **Provenance index** | `made_from`: child, parent, kind, label, author, time. | M4 — rebuilt from §6.3's standard attributes where they carry it; only the rest is kept |

The converter version is the piece SlicerLive's content-addressed model lacks: a fixed reader
produces different bytes from unchanged source files, so a hash of the *source* never invalidates
a stale conversion.

**Left in Albula**, recorded so they are not re-proposed:

- **The BIDS / OpenNeuro converter** — neuro-specific; SlicerLive stays modality-neutral.
- **Public / not-public database flags, and cohorts** — application policy.
- **`BEGIN IMMEDIATE` single-writer discipline and backup rotation** — SQLite-writer concerns;
  SlicerLive reads SQLite and never writes it. Revisit if the desktop app becomes a SQLite writer.
- **Scenes as JSON rows with a versions table** — SlicerLive's scene save *is* the MRCOM derived
  series (§3.4), with history in mrson commits ([`MRSON-COMMITS-FORKS.md`](MRSON-COMMITS-FORKS.md)).
  The direction to encourage is Albula writing the MRCOM object on save (§9.8), not the reverse.

---

## 7. Milestones

**M1 — the format, the standard objects, and the TypeScript writer/reader.** Done: 1–4, 6–18, 20
19 and 21 (14c closed by §9.5). Open: 5 (the dcmjs PRs, upstream — §5), 14b (blocked, §9.3), 23,
then 14d; 22 is on hold.

| # | Task | Files |
|---|---|---|
| 1 | Format spec; reconcile the mrson doc with reality | `docs/MRCOM-SCENE-BUNDLE.md`, `docs/MRSON-LIVESCENE.md` |
| 2 | `mrson/`: schema, `validate.ts`, `validate.py`, unit tests | `mrson/**` |
| 3 | Conformance: real producer output validates; TS↔Python parity | `mrson/{conformance,validate-parity}.test.ts` |
| 4 | mrson type additions; closure fixes | `render/mrson.ts`, `logic/bulk.ts` |
| 5 | dcmjs write support | five PRs, §5 |
| 6 | Vendor dcmjs; repoint the loaders | `render/vendor/dcmjs/*`, `logic/readers/dicom-series.ts`, `idc-worker.js` |
| 7 | Shared byte helpers | `logic/bytes.ts` |
| 8 | Format module + VR guard | `logic/mrcom/{format,vr}.ts` |
| 9 | SC pixel builder | `logic/mrcom/sc-pixels.ts` |
| 10 | Shared synthetic DICOM fixtures | `logic/readers/synthetic-dicom.ts` |
| 11 | Writer | `logic/mrcom/write.ts` |
| 12 | Reader | `logic/mrcom/read.ts` |
| 13 | Non-destructive scene load | `logic/mrcom/load.ts` |
| 14 | Reference resolution + the resolver registry | `logic/mrcom/{resolve,resolvers}.ts`, `sources/*`, `logic/idc/index-api.ts` |
| **14a** | **SEG: write and read, with the §3.5 fallback** | `logic/dicom/segmentation.ts` |
| **14b** | **Surface Segmentation: write and read** | `logic/dicom/surface-segmentation.ts` |
| **14c** | **Rework the writer and reader to the derived-series shape** | `logic/mrcom/{write,read}.ts`, `mrson/schema/bulk.schema.json` |
| **14d** | **Label Map Segmentation (`…66.7`): write and read** — one labelmap, not a frame per segment; transfer syntax per §9.9 | `logic/dicom/labelmap-segmentation.ts` |
| 15 | DOM-free guard test | `logic/mrcom/no-dom.test.ts` |
| 16 | Screenshot capture | `render/capture.ts` |
| 17 | UI panel + test hooks | `render/demos/mrcom-panel.ts` |
| 18 | Browser round trip, synthetic | `harness/mrcom.browser.test.ts` |
| 19 | Real IDC round trip, `SL_NET`-gated | `logic/mrcom/sources/idc.net.test.ts` |
| 20 | External validation: pydicom checker, `dcmdump`, unmodified-Slicer import | `tools/mrcom_check.py` |
| 21 | CI + harness docs | `.github/workflows/test.yml`, `docs/HARNESS.md` |
| **22** | **VR guard in the SEG writer.** `seriesDescription`, `contentDescription`, `softwareVersions` and every other string option go to dcmjs unchecked today; route them through `coerceAll` and report coercions in `notes`. Albula's SEG files fail `dciodvfy` on exactly this (`ContentDescription`, `SoftwareVersions` over `LO`'s 64). | `logic/dicom/segmentation.ts` |
| **23** | **The conformance bar in CI** (§2): GDCM, DCMTK and dcm2niix read every writer's output (SC, SEG, Label Map SEG), and `dciodvfy` passes it | `tools/mrcom_check.py`, `.github/workflows/test.yml` |

**M2 — Slicer plugin.** `DICOMMRCOMPlugin.py` with pydicom. `examineFiles` keys on a precached
`"4d43,0010"`; `load()` is an **additive merge**, never `vtkMRMLScene::Connect()` (which clears the
scene — the old plugin's worst behaviour); `export` writes the derived series **and inserts it into
the DICOM database**, which `DICOMExportScene.py` never did. Slicer already reads SEG; a Surface
Segmentation reader is the new part.

**M3 — read-only database backends.** The `ctkDICOMDatabase` backend is **built**
(`logic/dicomdb/`, §6.2) and reads a real Slicer database. **Open: the Albula backend**,
`logic/dicomdb/albula.ts` over `albula.sqlite`, behind the same `DicomDatabase` interface; it waits
on the schema from Ron (§6.2, §9.1).

**M4 — the TypeScript-native catalog.** Same interface, OPFS/IndexedDB-backed, for SlicerLive with
no external filesystem — plus the conformance test that runs one query set against every backend
(§6.2). It adopts §6.6's rules: columns marked rebuildable or kept; an import that never rewrites a
stored file and commits one series per transaction; working copies keyed on source fingerprint
**plus converter version**, recording each slice's SOP Instance UID and frame; a header view by
keyword with private and binary elements left in the files; the private-attribute survey; a
maintenance check that repairs only derived data; scenes as roots for move and delete; a
provenance index rebuilt from standard attributes.

**M5 — the browser UI.** Promote SlicerRad's `pacs-browser.ts` + `catalog/rollups.ts` +
`catalog/handle-store.ts` into SlicerLive. Reconcile **three** existing browsers — CTK's two
generations, SlicerRad's, and Albula's. Adopt CTK's two layers: `ColumnDisplayProperties` for the
table, and Punzo's visual-browser **role set** for cards (`IsCloud`, `InstancesLoaded`,
`ThumbnailPath`, filtered-versus-total counts kept separate). Albula's derived-series nesting is a
requirement, not a nice-to-have — an MRCOM save *is* a derived series.

**M6 — dicomWeb, markups, and the rest.** STOW-RS, QIDO discovery, DIMSE/VNA through Slicer; the
credentialed resolvers (`s3-signed`, `gcs`, `azure-blob`, token `wado-rs`); markup → SR TID 1500 and
GSPS, which is where §2's private-SR-template layer finally gets built.

**M7 — do not orphan the old bundles.** A reader for `(cadb,*)` `SlicerDataBundle` instances that
converts the embedded `.mrb` to mrson, so a decade of saved scenes can migrate rather than strand.

---

## 8. How to run things

```
deno test -A --no-check mrson/            # schema, conformance, TS↔Python parity (needs python3)
deno test -A --no-check logic/mrcom/      # the writer, reader, load, save, VR guard, DOM-free guard
deno test -A --no-check logic/dicom/      # the SEG writer
deno test -A --no-check logic/dicomdb/    # SQLite, the directory backends, the ctk adapter
deno run -A mrson/validate.ts <file>      # validate a scene or an MRCOM manifest
python3 mrson/validate.py <file>          # the same, from Python
deno run -A test/run.ts                   # the hermetic T1 tier — what CI runs
deno run -A test/run.ts --all             # + GPU, browser, Slicer-parity tiers
```

The proof of concept, end to end (§4a):

```
deno run -A logic/dicomdb/fixtures/make-live-fixture.ts /tmp/demo-db
deno run -A npm:esbuild@0.21.5 render/demos/mrcom-browser.ts --bundle --format=esm \
  --outfile=render/demos/mrcom.js
python3 -m http.server 8130 --directory render/demos    # then open http://localhost:8130/mrcom.html
deno run -A harness/dicomdb-server.ts /tmp/demo-db --write   # ... or reach it over HTTP instead
deno test -A --no-check harness/mrcom.browser.test.ts        # needs Chrome on :9222 and :8130
```

The conformance suite also validates the published gallery scenes when `pieper/live` is checked out
beside this repo, or `SLICERLIVE_GALLERY` points at them; it skips rather than fails otherwise.
`serialize_mrson.py` output needs a running Slicer, so a fixture is captured once into
`mrson/fixtures/` — the recipe, and the warning to check a fixture for patient data first, are in
[`../mrson/fixtures/README.md`](../mrson/fixtures/README.md).

## 9. Open questions

1. **Where does Albula sit in §6.2?** **Reopened and answered 2026-11-23.** It was deferred until
   the FSA adapter existed; the adapter exists, and Albula has since moved to `albula.sqlite`. So it
   gets its own read-only backend behind `DicomDatabase` (M3), which waits on the schema from Ron.
   **Off the critical path (2026-12-25):** nothing is scheduled behind it.
2. **Minted frames of reference.** §3.5 case 3: a surface from a non-DICOM volume needs a
   `FrameOfReferenceUID` that nothing else shares. Mint and record, or refuse to write a surface at
   all in that case? §3.6 removes the question eventually; it stands until then.
3. ~~**The `OL` PR.**~~ Raised; the branch exists but is not merged, which now blocks 14b — §9.3.

### 9.3 Surface Segmentation needs the `OL` value representation — DEFERRED, meshes embed

**Decided 2026-11-02 (Ron/Steve): surfaces are not critical; carry the mesh bytes in the private
block for now and fix dcmjs later.** That is what the writer already does — `points`, `triangles`
and `normals` are ordinary content-addressed blobs, they have no DICOM origin so `auto` embeds
them, and they round-trip byte-identically (pinned by a test in `write.ts`'s suite). Nothing has
to change when `OL` lands: the `dicom-surface` descriptor shape is already reserved, so a surface
becomes referenceable without touching the format.

The blocker below stands for *conformant Surface Segmentation objects*, which is now a later
milestone rather than part of M1.



A conformant Surface Segmentation carries its triangles in `LongTrianglePointIndexList
(0066,0041)`, which the current standard defines as `OL`/`1`. The vendored dcmjs cannot write it:
`createByTypeString("OL")` falls back to `UN`, and its dictionary still has the pre-CP `UL`/`3-3n`
definition. The fix exists — the `other-long-vr` branch in the dcmjs checkout, commit `73dcedf`,
which is PR #632 — but it is **not merged into `mrcom-integration`**, so the vendored build at
`b02ee51` predates it.

Writing the indices as `UL` instead would match dcmjs's own dictionary and the pre-CP standard, and
would be wrong against the current one. So this waits on a decision, because
`render/vendor/dcmjs/README.md` says to treat that branch as read-only input and raise a needed
change rather than commit one:

> **merge `other-long-vr` into `mrcom-integration` and rebuild the vendored artifacts?**

Nothing else in MRCOM is blocked by it.

### 9.4 The `idc` instance source — CLOSED

**Done 2026-12-25.** `logic/mrcom/sources/idc.ts` asks the IDC API where a SeriesInstanceUID is
served from now and hands off to the `s3` source, so all five sources §3.8a names ship. Two things
it does not do yet: no writer emits an `idc` hint on save (the demo writes `local-study` only), and
no page registers it — both are one line each when a page saves over IDC data.

### 9.5 Task 14c — CLOSED

**Decided 2026-11-02 (Ron/Steve): avoid the duplication; `save-scene.ts` is the derived-series
writer.** `write.ts` stays the thing that writes one Secondary Capture, which is what its name
says. The reasoning, kept because it is the kind of thing that gets re-proposed:

§4's table said the writer should produce a derived series rather than one Secondary Capture.
`logic/mrcom/save-scene.ts` now does exactly that from the outside — one SEG series, one OT series,
a report naming every instance — and it is the path the demo and the browser test use. Reworking
`write.ts` to do it too would be a second implementation of the same orchestration. The proposal is
to **close 14c as satisfied by `save-scene.ts`** and keep `write.ts` as the thing that writes one
Secondary Capture, which is what its name says.

### 9.6 Live paint for real ground truth — DONE, with four things to decide (on hold)

Done 2026-11-02, for the LNQ / PanTS annotation path (commits `c5bf73c`, `d7269e1`):

- **The hand's path, not the chords between dropped frames.** `logic/stroke-path.ts` resamples a
  stroke with a centripetal Catmull-Rom spline and splits at turns sharper than 60 degrees, so a
  traced curve is a curve and a deliberate right angle stays exact (0.00 mm outside the turn, down
  from 1.48 mm). Batches overlap by `STROKE_OVERLAP` points, because the curve through a point
  depends on its neighbours on both sides.
- **Both views update mid-drag.** `logic/paint-bus.ts` publishes the touched box synchronously; the
  display uploads that box and coalesces the bakes - 2D per frame, 3D when the GPU has caught up,
  consuming everything since. Measured: 13 moves to 13 strokes, 12 2D bakes, 12 3D bakes, 0 commits,
  all before the button came up.
- **No thinning of input, no bookkeeping in front of the hand.** The 60 ms send gate is gone (it only
  discarded where the hand had been); storage is debounced behind the pointer with a 1.5 s deadline.
- **The session is recorded.** `logic/telemetry.ts` - identity, subject, working time, tools, the
  correction signal, and what the display cost. `window.__telemetry()` / `__telemetryGaps()`.

Two bugs surfaced while measuring, both losing voxels that were already on screen: a commit asked
for during another was dropped and never retried (half a stroke, intermittently), and the
touched-chunk set was cleared wholesale after an encode. Both have regression tests.

**Questions for Steve:**

1. **Where does a session record go?** It is in memory and exported only when asked. Options: a
   private element in the MRCOM scene instance (travels with the scene, but it is a de-identification
   surface - see §10.1), a sidecar JSON beside the written series, or both. Not guessed.
2. **Is a region-accurate 3D bake worth a third scratch volume?** The smooth bake runs over the whole
   volume today because a region would leave a blurred halo ring with two ping-pong textures. A third
   costs 8 bytes per voxel. `seg.3d.bake`'s `absorbed` field answers this from real sessions - if it
   is routinely 1, nothing is needed.
3. **What else should telemetry record?** Painting, baking and storing are instrumented. Undo/redo
   counts, slice navigation and window/level changes are not, and undo/redo in particular is a
   direct uncertainty signal. Worth adding before the first real session?
4. **Timings are CPU-side submit costs, not GPU completion.** Honest about it in the code. If "when
   the pixels lit up" matters for the quality covariate, that needs frame instrumentation.

### 9.7 duckn and SlicerLive's zarr descriptor

Albula's working copies carry Michael Halle's **duckn** description on each zarr array (LPS space,
origin, axis directions in mm, each slice's DICOM metadata by keyword), beside Albula's own block for
the grid (dimensions, IJK-to-RAS) and each slice's SOP Instance UID and frame. SlicerLive's zarr
descriptor knows nothing of duckn. If the two matched, or one were a superset of the other, Albula
and SlicerLive could share working copies instead of each converting the same series. **Ask Michael
and Ron; not guessed.** Off the critical path (2026-12-25).

### 9.8 Albula's scenes and MRCOM

Albula keeps a saved scene as an mrson JSON row in `albula.sqlite` with a versions table; its 26
MRCOM objects were written separately, and writing one on save is "planned". Until a save writes
the derived series, an Albula scene cannot leave Albula. The 26 stored objects also predate the
conformance fixes now in `write.ts` and fail `dciodvfy` on exactly those three points (empty
`ReferencedSeriesSequence` instance references; `PatientOrientation` and `Laterality` missing,
Type 2C). Since a stored file is never rewritten, regenerating them means new series. **Raise with
Ron.** Off the critical path (2026-12-25).

### 9.9 Which transfer syntax for Label Map Segmentation (task 14d)

Albula deflates its label maps (Deflated Explicit VR Little Endian, `1.2.840.10008.1.2.1.99`), and
that is what makes them small. But the `dciodvfy` build Ron used (dicom3tools 20260901) could not
read that transfer syntax at all, even on a copy deflated by DCMTK — so under the §2 bar it does
not pass today. **Not decided:** measure size and check all four readers for Deflated Explicit VR
LE (with a newer `dciodvfy`), RLE Lossless, and whatever other lossless encapsulated syntax the
current standard offers, on a large label map (Albula's reference: 418 MB of pixel data).

## 10. Open risks

1. **De-identification is the one to get right now, not later.** The screenshot is burned-in
   annotation (`BurnedInAnnotation` is always `YES`), and a private block can carry PHI past a tool
   configured to retain private tags. Any mrson `dicom` carry-forward bag is restricted to a declared
   whitelist. Reference mode also names UIDs, which are identifiers under most profiles — a save
   shared outside its origin must be de-identified **as a whole**, with UIDs remapped consistently
   across every new instance, the private block, the manifest *and* the reference sequences. Writing
   real SEG and Surface Segmentation objects **increases** this surface, because each carries its own
   composite context.
2. **`voxelDigest` must stay pinned to the byte** (C order `(z,y,x)`, post-rescale, native dtype,
   little-endian, unpadded) or TypeScript and pydicom will disagree — the same class of failure
   `render/test/commits-conformance.test.ts` exists to prevent for canonical numbers.
3. **Reference-mode trust.** If a source series is re-encoded, `voxelDigest` fails. Default is to
   **fail loudly**; showing different pixels under a scene's name is worse than not opening it.
4. **Size.** A bundle is built as one byte buffer, so embedding a whole study exhausts memory before
   it exhausts DICOM. The writer refuses above a cap and says to use reference mode.
   `MRCOMBundleUID` is reserved as the splitting point for a future multi-instance bundle.
5. **WebGPU canvas readback** for the screenshot: `drawImage(gpuCanvas)` is only reliable in the same
   task as the present. The robust path is render-to-texture plus `copyTextureToBuffer`. Keep the
   placeholder path so a write never fails because capture did.
