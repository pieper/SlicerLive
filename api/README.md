# `sl` — the SlicerLive app API (prototype)

One global, `sl`, for building a viewer or reading app on plain HTML and CSS: you lay out the
page, `sl.view(el, kind)` puts a view in any element, `sl.load(source)` fills them, and handles
(`sl.volume`, `sl.segmentation`, `sl.camera`, ...) change what is shown. The whole surface is
[sl.d.ts](sl.d.ts); a misspelt name or bad value throws an error that lists the valid ones.

```sh
deno run -A api/build.ts            # -> api/dist/slicerlive.js (+ DICOM worker files, sl.d.ts)
deno run -A api/build.ts --serve    # also serve api/ at http://localhost:8140/examples/
deno test -A --no-check api/
```

A page uses it with no build step of its own:

```html
<script type="module">
  import { sl } from "./slicerlive.js";
  sl.view(document.getElementById("axial"), "axial");
  await sl.load({ idc: { series: "..." } });
</script>
```

Examples: [examples/segroulette.html](examples/segroulette.html) and
[examples/bir.html](examples/bir.html) are the gallery's SEGRoulette and a cut-down BIR rewritten
as short scripts on `sl`.

## Building a custom app on it

Copy `api/dist/` next to your app (or serve it) and import `slicerlive.js`; put `sl.d.ts` in the
project for editor completion. If the app needs something `sl` does not have, add it here rather
than in the app, so the next app gets it too.

## Status

Prototype, now built on LiveScene. Nothing here is a stable interface yet.

`sl` holds a `LiveScene` as its model. `sl.load(...)` writes mrson nodes into it (an `image` with
content-addressed zarr chunks and its `scalarVolumeDisplay`, a `volumeRenderingDisplay` with its
`transferFunction` and a crop-box `markup`, a `segmentation`, the slice composites); the views are
the ones the Slicer app uses ([`mountLiveViews`](../render/moduleserver/live-views.ts), LiveScene's
displayable managers), hosted in the page's own elements; and every handle reads a node field and
writes with `scene.write(op)` ([model.ts](model.ts) is the whole mapping, and runs under
`deno test` with no GPU). A drag in a view writes the same nodes, and "change" events are read off
the scene's feed, so they fire whichever of the two moved something. `sl.lib.live` is the
LiveScene, for what the handles do not cover.

Known gaps against the version built on the renderers:

- One view of each kind per page: a second "axial" view throws (each kind is one layout cell).
- A segmentation with overlapping segments shows only its first label layer (a console warning
  says so), and segments are drawn in 3D as a smoothed colour volume, not as SDF surfaces.
- Each load compresses the voxels into chunks and the displayable managers decompress them
  again, twice (one GPU volume for the slices, one for the 3D view), so a load uses more time and
  memory than before.
- `sl.scene` (`toJSON`/`apply`/`share`/`push`) is still its own small document sent over a
  BroadcastChannel. It reads and writes the LiveScene through the handles, but it is not yet the
  mrson document, and sharing is not yet a LiveSync peer.
- `view.maximized` is page layout (a CSS class), not scene state.

Next: make the shared scene the mrson document over LiveSync, then per-view layers, link groups,
several segmentations, markup tools, case lists and results forms.
