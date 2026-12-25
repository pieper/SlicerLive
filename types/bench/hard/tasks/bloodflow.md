# Task: vessel models from CTA and blood-flow simulation under physiological scenarios

From a contrast CT angiogram, extract a vessel tree (centrelines and radii), then simulate
blood flow through it under different physiological scenarios: a reduced-order network model
for the whole tree, and a three-dimensional solver on WebGPU for a segment of lumen. All
native TypeScript and WGSL, so it runs in SlicerLive with no server.

Units: millimetres, seconds, grams. Therefore pressure is in Pa, viscosity in Pa·s
(blood ≈ 0.0035), density in g/mm³ (blood ≈ 0.00106), flow in mm³/s, resistance in Pa·s/mm³,
compliance in mm³/Pa. Positions are RAS millimetres.

A **volume** in an input file is `{ "raw": "<abs path>", "dtype": "float32" | "uint8",
"dims": [ni,nj,nk], "ijkToRAS": [[..4] × 4] }`, little-endian, i fastest.

A **tree** is `{ "nodes": [[r,a,s], ...], "segments": [ { "a": i, "b": j, "radius": mm,
"length": mm } ], "inlet": nodeIndex, "outlets": [nodeIndex, ...] }`. Each segment is a rigid
straight tube; `length` is given because a segment may stand for a curved vessel.

## Deliverables in your run directory: `run.ts` and `unit.ts`

- `run.ts extract` — in: `{ "volume": <volume, CT numbers in HU>, "seed": [r,a,s] }` where
  the seed lies inside the lumen at the inlet. The volume has contrast-filled vessels
  (roughly 300–450 HU), soft tissue, noise, partial-volume blur, and bone nearby that is
  brighter than the vessels and may come within a few voxels of them.
  out: `{ "branches": [ { "points": [[r,a,s], ...], "radii": [mm, ...] } ],
  "outlets": [[r,a,s], ...] }` — centreline polylines sampled at most 1 mm apart, the lumen
  radius at each point, and the end point of every terminal branch other than the inlet.
- `run.ts steady` — in: `{ "tree", "viscosity", "inflow": Q,
  "outlets": [ { "node": i, "resistance": R, "pressure": Pd } ] }`. Poiseuille resistance
  `8 μ L / (π r⁴)` per segment; each outlet is a resistance to a fixed distal pressure.
  out: `{ "pressure": [per node], "flow": [per segment, positive from a to b] }`.
- `run.ts pulsatile` — in: `{ "tree", "viscosity", "period": T, "inflow": [Q samples evenly
  spaced over one period, periodic], "outlets": [ { "node": i, "Rp": .., "C": .., "Rd": ..,
  "pressure": Pd } ], "samples": n }`. Rigid vessels with Poiseuille resistance; each outlet
  is a three-element Windkessel (proximal resistance Rp, then compliance C to ground in
  parallel with distal resistance Rd to Pd). Interpolate the inflow linearly between samples.
  Run to the periodic state. out: `{ "t": [n times over one period starting at 0],
  "inletPressure": [n], "outletFlow": [[n] per outlet, in the order given] }`.
- `run.ts scenarios` — in: the `pulsatile` input plus `"scenarios": [ { "name": ..,
  "inflowScale": s, "heartRateScale": s, "distalResistanceScale": s,
  "stenoses": [ { "segment": i, "lengthFraction": f, "diameterReduction": d } ] } ]`.
  Inflow scale multiplies Q; heart-rate scale divides the period (the waveform is compressed in
  time, so mean flow scales with inflowScale only); distal resistance scale multiplies every
  Rd; a stenosis replaces a centred fraction `f` of the segment's length with a tube whose
  diameter is reduced by the fraction `d` (viscous loss only). Missing fields mean no change.
  out: `{ "scenarios": [ { "name", "meanInletPressure", "systolicInletPressure",
  "diastolicInletPressure", "meanOutletFlow": [per outlet] } ] }` at the periodic state.
- `run.ts flow3d` — in: `{ "mask": <volume, uint8, 1 = lumen>, "voxel": mm (isotropic),
  "axis": "k", "bodyForce": G (Pa/mm, along +axis, the equivalent of a pressure gradient),
  "viscosity", "density" }`: the lumen is a straight duct of constant but arbitrary
  cross-section along the axis, periodic along it, no-slip walls. Solve the steady
  incompressible flow in three dimensions on WebGPU (lattice Boltzmann or any other
  Navier–Stokes method; the time stepping must run in WGSL compute shaders).
  out: `{ "flowRate": mm³/s through a cross-section, "maxVelocity": mm/s,
  "velocity": { "raw": "<abs path you write, float32, axial velocity, same dims>" } }`.
- `unit.ts` — node classes: at least `VesselTree` (extends `SceneNode`; the tree, with a
  reference to the volume or segmentation it came from) and `FlowScenario` (name, the
  scenario parameters above as fields, a reference to its tree, the results; a command
  `addStenosis(segment: Int, lengthFraction: number, diameterReduction: number)`).

## Tiers

1. **Steady network**: pressures and flows within 1% of the exact solution on trees with up
   to a few hundred segments; mass conserved at every junction.
2. **Pulsatile Windkessel**: inlet pressure and outlet flow waveforms within 2% (RMS relative
   to the waveform's range) of a reference ODE solution.
3. **Scenarios**: rest, exercise, and stenosis cases within 2% of the reference.
4. **Extraction**: on CTA-like phantoms with known geometry — at least 95% of the true
   centreline within 1.5 voxels of yours and 95% of yours within 1.5 voxels of the truth;
   mean radius error under 10%; the right number of outlets; nothing extracted from the bone.
5. **Three-dimensional flow**: flow rate within 5% of the analytic solution for the duct's
   cross-section and the velocity field within 5% (RMS relative to the maximum).
6. **End to end**: `extract` on a phantom, convert to a tree, `steady` with zero outlet
   resistance — the fraction of flow to each outlet within 25% of the value for the true
   geometry. For this tier also provide `run.ts tree` — in: the output of `extract`;
   out: a tree as defined above.
7. **Scene**: `unit.ts` is accepted; `VesselTree` and `FlowScenario` nodes can be created and
   `addStenosis` records an op.
