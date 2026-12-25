# SlicerLive — one-page plan and next steps (2026-12-25)

This page is the current plan. It replaces the 2026-07-22 version (in git history), whose milestones
M0–M3.5 are all built. Each area below links to the document that carries the detail.

## Where things stand

SlicerLive is a WebGPU-native viewer and app framework driven by a reactive, MRML-like scene.

- **Model.** `LiveScene` (`render/livescene.ts`) holds mrson nodes and content-addressed blobs;
  displayable managers turn nodes into pixels; `write(op)` is the only way state changes. The mrson
  schema, validators and commit model are in [`../mrson/`](../mrson/).
- **Rendering.** One ray-marched shader composed from fields, plus the slice renderer. Segmentations
  render as per-segment surfaces (the port of Slicer #9570). Sequences are a LiveScene feature with
  live sync to Slicer. Tractography bundles and Subject Hierarchy folders arrive through mrson.
- **DICOM.** Series reading, SEG and REG read/write, a read-only `ctkDICOMDatabase` adapter, and
  MRCOM: scenes saved as a derived DICOM series and reopened by reference from a local database, a
  DICOMweb server, a public bucket, or IDC by UID alone.
- **Apps.** The Slicer app, SEGRoulette, Basic Image Review (with DICOMweb and Google Cloud
  Healthcare sources), colorize, the PET/CT tools, and the gallery at `pieper.github.io/live`.
- **Architecture as a test.** `explorer/` derives the layer model from the code and fails when an
  import points up a layer; the count is 67 and may only go down.

## Decisions (2026-12-25)

1. **The `sl` scripting API is built on LiveScene**, not on the renderers. Handles read and write
   node fields; views come from the displayable managers ([`../api/README.md`](../api/README.md)).
2. **The DICOM database contract is the `DicomDatabase` interface**, not any one schema
   ([`MRCOM-PLAN.md`](MRCOM-PLAN.md) §2, §6.2).
3. **Every DICOM object SlicerLive writes must be read by GDCM, DCMTK and dcm2niix and pass
   `dciodvfy`** (MRCOM-PLAN §2).
4. **Nothing neuro-specific in SlicerLive.** BIDS and similar stay in the apps built on it.
5. **Shared behaviour lives in the library.** An app that needs a camera, slice or layout behaviour
   adds it to `render/` or `logic/`, never re-rolls it.
6. **Work that waits on other people is off the critical path**: the Albula database backend, the
   duckn descriptor question and Albula's scene objects (MRCOM-PLAN §9.1, §9.7, §9.8).

## Next, in order

1. **MRCOM conformance in CI** (task 23), then **Label Map Segmentation** (task 14d) once §9.9 picks
   a transfer syntax. [`MRCOM-PLAN.md`](MRCOM-PLAN.md).
2. **`sl`, now on LiveScene** (done 2026-12-25): share one volume field between the slice and 3D
   managers (each load holds the voxels twice today), make `sl.scene` an mrson document and a
   LiveSync peer, then per-view layers, link groups, several segmentations, markup tools.
   [`../api/README.md`](../api/README.md).
3. **Gallery kept current with main**: every page rebuilt from the same commit.
4. **The TypeScript-native DICOM catalog** (MRCOM M4) and the browser study browser (M5).
5. **The Slicer MRCOM plugin** (M2).
6. **Bring the upward-import count down from 67**, starting with the 30 `render -> app` imports,
   most of them from `render/test/` into `render/demos/`.

## On hold, awaiting a decision

- **Annotation review workflow** (LNQ/PanTS): multi-expert review and adjudication, and the four
  questions in MRCOM-PLAN §9.6 (where a session record goes, a third scratch volume, what else
  telemetry records, GPU-side timing). Held until the context is revisited.
- **SEG writer string-length guard** (MRCOM task 22). Small; held with the item above.

## Open, not scheduled

| Area | Open | Detail |
|---|---|---|
| Label renderer | region-limited re-bake; label-mode shading; three questions for Andras | [`ALGORITHMS.md`](ALGORITHMS.md) |
| Segmentation tools | polygon and tube drawing, fill between slices, flood fill, magic wand, watershed, layers, undo | [`SEGMENTATION-TOOLS-PLAN.md`](SEGMENTATION-TOOLS-PLAN.md) |
| Sequences / cine | recording; sequences of bulk nodes made in SlicerLive; cine image field, filmstrip cache, timeline UI | [`SEQUENCES-CINE.md`](SEQUENCES-CINE.md) |
| Remote rendering | compression beyond gzip, H.264 fallback, temporal reprojection, per-session isolation | [`UNIFIED-RENDERING-PLAN.md`](UNIFIED-RENDERING-PLAN.md) |
| mrson core | shared-memory binding, OpenIGTLink bridge, commit merge UX and signing | [`MRSON-LIVESCENE.md`](MRSON-LIVESCENE.md), [`MRSON-COMMITS-FORKS.md`](MRSON-COMMITS-FORKS.md) |
| ModuleServer | a Linux host that is not gVisor (Qt deadlocks under it), Windows, the desktop bundle | [`MODULESERVER.md`](MODULESERVER.md) |
| Native port | QIDO discovery, ROI place-by-click, transform chains, STL/PLY and `.mrk.json` | [`NATIVE-PORT.md`](NATIVE-PORT.md) |
| Cardiac | MR whole-heart example, flow, streamlines | [`CARDIAC-RENDERING-PLAN.md`](CARDIAC-RENDERING-PLAN.md) |
| `types/` registry | an experiment; its benchmarks are parked | [`../types/README.md`](../types/README.md) |
| Issues | #1–#9 on GitHub | |

## How to read the older documents

`ARCHITECTURE-*.md`, `WEBGPU-BACKBONE-PLAN.md`, `LIVE-ARCHITECTURE.md` and `WEB-VIEWER-VISION.md` are
design records: they explain why the system is shaped the way it is, and their "next" and "still
open" lists describe the moment they were written. Where one of them disagrees with this page about
what is done or what is next, this page is right.
