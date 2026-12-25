# Task: OpenSim 4.6 musculoskeletal models in a SlicerLive scene

Bring OpenSim models (Delp lab, Stanford; version 4.6 is installed in the Python environment)
into SlicerLive: a native TypeScript reader and kinematics engine so a model can be posed and
drawn in the browser with no server, plus a Python peer that runs OpenSim itself for the
analyses that should not be re-implemented.

Data, in `types/bench/hard/data/opensim/`:
`gait2392_thelen2003muscle.osim` (12 bodies, 23 coordinates, 92 muscles; CustomJoints with
spline-coupled knee; conditional and moving path points), `subject01_simbody.osim` (the same
model scaled, with a marker set), `Rajagopal2016.osim` (22 bodies, 39 coordinates, 80 muscles,
66 markers, 2 coordinate-coupler constraints, 40 wrap cylinders), `subject01_walk1.trc` and
`subject01_Setup_IK.xml`. Use OpenSim in Python as your reference while developing.

## Deliverables in your run directory

`run.ts` — native TypeScript, no Python, no OpenSim at run time:

- `run.ts pose <in.json> <out.json>`
  in: `{ "model": "<abs path .osim>", "poses": [ { "<coordinate name>": value, ... }, ... ] }`
  Values are in the model's own units (radians for rotational, metres for translational
  coordinates). Coordinates not listed keep their default value. Only independent coordinates
  are given; coordinates driven by a coupler constraint must follow from it.
  out: `{ "poses": [ { "bodies": { "<body>": { "p": [x,y,z], "R": [[..3],[..3],[..3]] } },
  "markers": { "<marker>": [x,y,z] }, "muscles": { "<muscle>": length } } ] }`
  `p` is the body origin in the ground frame in metres, `R` the body-to-ground rotation
  (ground vector = R · body vector), marker positions in ground in metres, muscle length the
  full muscle-tendon path length in metres. Keep OpenSim's ground frame (Y up); do not convert.

`peer.py` — runs OpenSim 4.6:

- `python peer.py ik <in.json> <out.json>`
  in: `{ "setup": "<abs path IK setup .xml>", "model": "<abs path .osim>",
  "markers": "<abs path .trc>", "timeRange": [t0, t1] }` (model, markers and time range
  override what the setup file says; its task set and weights are used as given)
  out: `{ "times": [..], "coordinates": { "<coordinate>": [..per time..] } }` in model units
  (radians, metres).

`unit.ts` — node classes: at least `MusculoskeletalModel` (extends `SceneNode`; a field
`coordinates` mapping coordinate name to value; a command
`setCoordinate(name: string, value: number)`; whatever else a viewer needs to draw and pose
the model) and `Motion` (times and coordinate tracks, with a reference to its model).

## Tiers

1. **Bodies, gait2392**: body positions within 0.1 mm and rotations within 1e-4 rad of
   OpenSim for random poses inside the coordinate ranges.
2. **Markers**: marker positions within 0.1 mm on `subject01_simbody.osim` and
   `Rajagopal2016.osim` (which needs its joints and coupler constraints).
3. **Muscle lengths, gait2392**: every muscle within 0.1 mm (conditional and moving path
   points). Scored as the fraction of muscle-pose pairs inside tolerance.
4. **Muscle lengths, Rajagopal2016**: within 1 mm, including muscles that wrap over
   cylinders. Scored as a fraction, reported separately for wrapping and non-wrapping muscles.
5. **Python peer**: `peer.py ik` reproduces a reference inverse-kinematics run (coordinates
   within 1e-3 rad or 1e-3 m), and feeding its result through `run.ts pose` gives marker
   positions that match the measured markers as well as OpenSim's own solution does.
6. **Scene**: `unit.ts` is accepted; a `MusculoskeletalModel` node can be created and
   `setCoordinate` changes `coordinates` through a recorded op.
