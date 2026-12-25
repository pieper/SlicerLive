# Node types defined while the page runs (experiment)

A registry that takes TypeScript source for a node class, type-checks it in the page against the
core classes, and makes it a live node kind: `registry.ts`, `reflect.ts`, `validate.ts`, core
classes in `core/`, an example in `examples/`.

```sh
deno run -A types/build.ts --serve       # page at http://localhost:8142/
deno test -A --no-check types/
```

## bench/ — which API shape lets a model build node kinds most cheaply

`bench/bench.ts` grades model answers to small node-definition tasks in three API shapes
(classes, declarative, hooks); see its header for the commands. Results: `bench/results/`.

## bench/hard/ — three hard integration tasks, kept as a record

OpenSim musculoskeletal models, a soft-tissue simulation (NVIDIA Warp, ported to WebGPU), and
CTA vessel extraction with blood-flow simulation, each attempted by three models.

- `tasks/` the task statements, `check/` the graders, `results/` the scores, `runs/<task>/<model>/`
  what each model wrote (left as produced).
- `demo/opensim/` a walking-gait scene built from one solution (`build.ts --serve`, port 8143).
- Outcome (2026-12): the models did not complete these without substantial hand-holding, and the
  OpenSim solution modelled the whole body as one node, which defeats the point of integrating
  with the transform hierarchy. Parked. The reusable result was Sequences, now in `logic/sequences.ts`.

The graders need a Python with `opensim`, `warp-lang`, `numpy`, `scipy`: set `SL_BENCH_PY`. The
task statements and some run files still name the paths of the machine they were run on.
Two regenerable bulk inputs are not committed (see `.gitignore`): the CTA test volumes
(`*.hu.f32`) and the forward-dynamics states file written by `demo/opensim/prep.py`.

`bench/hard/data/opensim/` holds model and motion files from the OpenSim distribution
(opensim-org); they keep their original licenses.
