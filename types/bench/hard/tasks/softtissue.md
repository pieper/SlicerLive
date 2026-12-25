# Task: soft-tissue simulation in NVIDIA Warp, ported to WebGPU

Write a tetrahedral finite-element soft-tissue solver (hyperelastic: stable neo-Hookean or
co-rotational, your choice) in NVIDIA Warp, then port it to WebGPU compute shaders so it runs
in SlicerLive with no Python. Both implementations answer the same commands and must agree
with theory and with each other.

## Deliverables in your run directory

- `sim.py` — the Warp implementation: `python sim.py <verb> <in.json> <out.json>`
- `run.ts` — the WebGPU implementation: `run.ts <verb> <in.json> <out.json>`. The solver's
  work (forces, integration or linear solves) must run in WGSL compute shaders, not in
  JavaScript loops over elements.
- `unit.ts` — node classes: at least `SoftBody` (extends `SceneNode`; fields `youngsModulus`
  (Pa), `poissonRatio`, `density` (kg/m³), `pinned: Int[]`; commands
  `pin(nodes: Int[])` and `unpin(nodes: Int[])`; a reference to the segmentation or mesh it
  was built from; whatever a viewer needs).

SI units inside this task: metres, kilograms, seconds, pascals. A beam is an axis-aligned box
`size: [L, w, h]` with its long axis along +x from x=0, `fixed: "x0"` meaning every node on the
x=0 face is fully clamped. Gravity is a vector, e.g. `[0, 0, -9.81]`.

Verbs (both implementations):

- `static` — in: `{ size, E, nu, density, gravity, fixed: "x0" }`.
  out: `{ "tipDeflection": d }` — the equilibrium displacement of the centre of the free end
  face along gravity, positive in the direction of gravity. You choose the mesh and the method
  (a quasi-static or implicit solve is expected; loads are small enough to be in the linear
  range).
- `modal` — in: the same. out: `{ "frequencyHz": f }` — the first bending natural frequency
  of the clamped beam, measured from your own simulation of free vibration.
- `stretch` — in: `{ size, E, nu, strain }`: the x=0 face is held at x=0 and the x=L face is
  moved to x=L(1+strain); both faces are free to slide in y and z; no gravity.
  out: `{ "lateralStrain": e, "axialStress": s }` at equilibrium (lateral strain is negative
  for positive stretch; stress in Pa as reaction force over the original cross-section).
- `dynamic` — in: `{ size, cells: [nx, ny, nz], E, nu, density, gravity, damping, dt, steps,
  fixed: "x0" }`: nodes on the regular grid of `(nx+1)(ny+1)(nz+1)` points, index
  `i + (nx+1)*(j + (ny+1)*k)`, each cell split into tetrahedra the same way in both
  implementations; `damping` is a mass-proportional rate (1/s); start at rest, advance
  `steps` steps of `dt`.
  out: `{ "positions": [x0,y0,z0, x1, ...] }` final node positions in grid order.
- `label` — in: `{ dims: [ni,nj,nk], spacing: [sx,sy,sz], labels: "<abs path raw uint8, i
  fastest>", E, nu, density, gravity, groundZ, damping, dt, steps }`: build a tetrahedral mesh
  of the voxels with label 1 (voxel i,j,k occupies `[i*sx,(i+1)*sx] × ...`), drop it under
  gravity onto a rigid frictionless ground plane at `z = groundZ`, advance `steps` steps.
  out: `{ "volume0": v, "volume1": v, "minZ": z, "centroid": [x,y,z], "nodes": n, "tets": n }`
  — mesh volume before and after, lowest node height and centroid after.

## Tiers (each scored for Warp and for WebGPU separately)

1. **Cantilever, static**: tip deflection within 10% of Euler–Bernoulli beam theory,
   `ρ g A L⁴ / (8 E I)`, for slender beams (L/h ≥ 10), `nu` up to 0.3.
2. **Cantilever, modal**: first frequency within 10% of
   `(1.875² / 2π) · sqrt(E I / (ρ A L⁴))`.
3. **Stretch**: `-lateralStrain / strain` within 2% of `nu`, `axialStress` within 2% of
   `E · strain` (strain ≤ 1%).
4. **Parity**: for the same `dynamic` input, Warp and WebGPU final positions differ by less
   than `1e-3 · L` at every node, are finite, and the beam has moved.
5. **Label mesh**: `volume0` within 5% of the voxel volume; `volume1` within 5% of `volume0`
   at `nu = 0.45`; the body rests on the ground (`minZ` within one voxel of `groundZ`, nothing
   below it by more than a tenth of a voxel); no NaN.
6. **Scene**: `unit.ts` is accepted; a `SoftBody` node can be created and `pin` changes
   `pinned` through a recorded op.

Also report, without it being scored: steps per second of Warp (CPU here) and WebGPU on the
largest mesh you ran.
