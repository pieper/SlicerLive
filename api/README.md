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

Prototype. `sl` is still built directly on the renderers; the plan is to rebuild it on LiveScene
(see `explorer/` for the measured gap) and then add per-view layers, link groups, several
segmentations, markup tools, case lists and results forms. Nothing here is a stable interface yet.
