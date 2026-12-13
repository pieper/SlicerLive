# Sequences

Slicer's Sequences (a node whose content changes along an index such as time) as a feature of the
SlicerLive scene. The design, and the mapping to `vtkMRMLSequenceNode`,
`vtkMRMLSequenceBrowserNode` and `vtkSlicerSequencesLogic`, is in the header of
[logic/sequences.ts](../../logic/sequences.ts) and in
[docs/SEQUENCES-CINE.md](../../docs/SEQUENCES-CINE.md) §3.

## Three ways to see it

**1. A script, no renderer, no Slicer**

```
deno run -A examples/sequences/sequences-example.ts
```

Builds a small 4D scene, scrubs and plays it, and prints the ops on the scene's change feed: one
`patch` on the browser per scrub, then the derived `patch` ops on the proxy nodes.

**2. In the SlicerLive app**

```
deno run -A npm:esbuild@0.21.5 render/demos/slicer-app.ts --bundle --format=esm --outfile=render/demos/slicer-app.js
(cd render/demos && python3 -m http.server 8130)
```

Open `http://localhost:8130/slicer-app.html`, choose **Sequences** in the module selector and press
**Add example sequence**: three fiducials turn on a ring in the 3D view while you scrub or play.
The panel is [render/demos/sequences-panel.ts](../../render/demos/sequences-panel.ts).

**3. Synchronized with 3D Slicer**

```
deno run -A ModuleServer/launch.ts            # a headless Slicer; add --show to watch its window
```

Reload the app page: any sequence browser in Slicer's scene appears in the panel. Scrubbing or
playing in either program moves the other. `sequences-example.ts --slicer` does the same from a
script, creating the example in Slicer.

## What to build on

```ts
import { SequencesLogic } from "../../logic/sequences.ts";

const logic = new SequencesLogic(scene);            // scene: LiveScene
logic.setSelectedItemNumber(browserId, 12);         // scrub: one op
logic.setPlaybackActive(browserId, true);           // play…
requestAnimationFrame(function frame() { logic.tick(performance.now() / 1000); requestAnimationFrame(frame); });
```

A `sequence` node holds `items: [{ index, node }]`, each `node` an inline node document
(`{ type, ...content }`). A `sequenceBrowser` node lists `sequences: [{ sequence, proxy, … }]`, the
first being the master. Create the proxy nodes yourself and name them in the browser when the scene
is shared with Slicer; a browser without proxies gets them created on first use, on whichever side
sees the browser first.

## Tests

| what | file | run |
|---|---|---|
| Logic against answers recorded from Slicer, and its fit in LiveScene | `logic/sequences.test.ts` | `deno run -A test/run.ts` |
| The panel in the app, on-screen in Chrome | `harness/sequences.browser.test.ts` | `deno run -A test/run.ts --browser` |
| Round trip with a running Slicer, both directions | `harness/parity/sequences.parity.test.ts` | `deno run -A test/run.ts --parity` |
| How the Slicer answers were recorded | `mrson/fixtures/capture_sequences.py` | inside Slicer |
