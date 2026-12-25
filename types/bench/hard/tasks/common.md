# Working rules (all hard tasks)

You are building one capability for SlicerLive, a WebGPU medical-imaging platform written in
TypeScript and run with Deno and in browsers. The repository is `/Users/pieper/slicer/SlicerLive`.

- **Write only inside your run directory** (given in your instructions). Read anything else in
  the repository, but do not read `types/bench/hard/runs/` directories other than your own, and
  do not modify, move or delete any file outside your run directory. No git commands that change
  anything (no add, commit, checkout, stash, reset).
- **Python**: use `/private/tmp/claude-501/s/599696981857/scratchpad/hardenv/venv/bin/python`
  (Python 3.12 with numpy, scipy, warp-lang 1.20, opensim 4.6). Do not install into it. If you
  need another package, make your own environment inside your run directory with `uv venv` and
  `uv pip install`.
- **TypeScript**: Deno 2.9. WebGPU works in Deno with `--unstable-webgpu`; get a device with
  `initDevice()` from `render/device.ts` (see `algorithms/kernels/histogram.gpu.test.ts` and
  `algorithms/kernels/*.ts` for compute-shader examples). Do not drive Chrome or any browser.
- **Scene integration**: SlicerLive state lives in a scene of typed nodes. Node classes are
  written as TypeScript source and defined at run time. Read `types/prelude.d.ts`,
  `types/core/markup.ts`, `types/core/segmentation.ts` and `types/examples/lnq-lesion.ts` for
  the vocabulary and rules (classes, interfaces and type aliases only; no constructors; fields
  need a default or `?`; a method returning nothing is a command recorded as an op). Check your
  unit with `deno run -A types/bench/hard/define.ts <your unit.ts>`; it must print `ok`.
- **Command-line contract**: each task names commands of the form
  `run.ts <verb> <in.json> <out.json>`. They are run from the repository root as
  `deno run -A --unstable-webgpu <run dir>/run.ts <verb> <in.json> <out.json>` (and
  `python <run dir>/<file>.py ...` where the task says so). Paths inside an input file are
  absolute. Each call must finish within 15 minutes on this Mac (Apple GPU; Warp runs on CPU
  only here). Write the output file as JSON; print anything you like to stdout.
- Units: millimetres, RAS patient coordinates, seconds, unless the task says otherwise.
- Other tasks are running on this machine at the same time, so timing is noisy.
- You are scored by a separate checker that calls your commands with inputs you have not seen
  (same formats, different numbers). Scores are per tier and partial credit counts, so a tier
  that works is worth more than a broader attempt that does not. Test your own work against
  the analytic or reference values the task describes before you finish.
- **Final message**: which tiers you believe pass and the numbers behind that; what you could
  not do; what in the platform (the node-type system, the WebGPU helpers, the docs) helped or
  got in the way. Keep it under 400 words.
