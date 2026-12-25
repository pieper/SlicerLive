# Architecture explorer

A read-only 3D view of SlicerLive's architecture that is derived from the code, never drawn by
hand: modules as blocks on one plate per layer, imports as edges, an app as a lit subgraph, and a
class browser beside the source. `layers.ts` (path -> layer rules) is the only hand-written part.

```sh
deno run -A explorer/build.ts            # -> explorer/dist/model.json, classes.json, explorer.js
deno run -A explorer/build.ts --serve    # also serve at http://localhost:8141/
deno test -A --no-check explorer/
```

`explorer.test.ts` also holds the layer rules as tests: the count of imports that point from a
lower layer up to a higher one may only go down (`BASELINE`).
