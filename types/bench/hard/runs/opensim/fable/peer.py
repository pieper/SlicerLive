"""OpenSim 4.6 peer for SlicerLive: the analyses that should not be re-implemented natively.

  python peer.py ik   <in.json> <out.json>   inverse kinematics (InverseKinematicsTool)
  python peer.py pose <in.json> <out.json>   reference forward kinematics, same contract as `run.ts pose`

ik in:  { "setup": IK setup .xml, "model": .osim, "markers": .trc, "timeRange": [t0, t1] }
        model, markers and time range override the setup file; its task set, weights and accuracy are used as given.
ik out: { "times": [...], "coordinates": { name: [... per time ...] } } in model units (radians, metres),
        plus "markerErrors": { "rms": [...], "max": [...] } in metres per frame.
"""
import json
import math
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ARGS = [os.path.abspath(a) for a in sys.argv[2:4]]
# OpenSim opens ./opensim.log on its first log message. Work from a scratch folder inside this run directory so
# that file, and any side files a tool writes, never land in the caller's working directory.
WORK = tempfile.mkdtemp(prefix="peer_", dir=HERE)
os.chdir(WORK)

import opensim as osim  # noqa: E402


def quiet():
    # Keep OpenSim from dropping opensim.log into the caller's working directory.
    try:
        osim.Logger.removeFileSink()
    except Exception:
        pass
    osim.Logger.setLevelString("error")


def read_sto(path):
    """Read an OpenSim .mot/.sto file: (inDegrees, labels, rows)."""
    in_degrees = False
    with open(path) as f:
        lines = f.read().splitlines()
    i = 0
    while i < len(lines):
        low = lines[i].strip().lower()
        if low.startswith("indegrees"):
            in_degrees = low.split("=")[1].strip() in ("yes", "true")
        if low == "endheader":
            i += 1
            break
        i += 1
    labels = lines[i].split("\t") if "\t" in lines[i] else lines[i].split()
    labels = [x.strip() for x in labels]
    rows = []
    for line in lines[i + 1:]:
        if line.strip():
            rows.append([float(x) for x in line.split()])
    return in_degrees, labels, rows


def ik(inp):
    setup, model_path, markers = inp["setup"], inp["model"], inp["markers"]
    t0, t1 = [float(x) for x in inp["timeRange"]]
    work = WORK
    try:
        model = osim.Model(model_path)
        model.initSystem()
        tool = osim.InverseKinematicsTool(setup, True)
        tool.setModel(model)
        tool.setMarkerDataFileName(markers)
        tool.setStartTime(t0)
        tool.setEndTime(t1)
        tool.setResultsDir(work)
        mot = os.path.join(work, "ik.mot")
        tool.setOutputMotionFileName(mot)
        tool.set_report_errors(True)
        tool.set_report_marker_locations(False)
        ok = tool.run()
        if not ok or not os.path.exists(mot):
            raise RuntimeError("InverseKinematicsTool failed")
        in_degrees, labels, rows = read_sto(mot)
        cs = model.getCoordinateSet()
        rotational = {}
        for i in range(cs.getSize()):
            c = cs.get(i)
            rotational[c.getName()] = c.getMotionType() == osim.Coordinate.Rotational
        times = [r[0] for r in rows]
        # The motion file rounds times to 3 decimals; take the exact frame times from the marker file.
        exact = [t for t in trc_times(markers) if t0 - 1e-9 <= t <= t1 + 1e-9]
        if len(exact) == len(times) and all(abs(a - b) < 1e-3 for a, b in zip(exact, times)):
            times = exact
        out = {"times": times, "coordinates": {}}
        for k, name in enumerate(labels):
            if k == 0 or name not in rotational:
                continue
            f = math.pi / 180.0 if (in_degrees and rotational[name]) else 1.0
            out["coordinates"][name] = [r[k] * f for r in rows]
        err = None
        for fn in os.listdir(work):
            if fn.endswith("_ik_marker_errors.sto"):
                err = os.path.join(work, fn)
        if err:
            _, el, er = read_sto(err)
            ix = {n: i for i, n in enumerate(el)}
            if "marker_error_RMS" in ix:
                out["markerErrors"] = {"rms": [r[ix["marker_error_RMS"]] for r in er], "max": [r[ix["marker_error_max"]] for r in er]}
        return out
    finally:
        pass


def trc_times(path):
    out = []
    with open(path) as f:
        for n, line in enumerate(f):
            if n < 5:
                continue
            parts = line.split()
            if len(parts) > 2:
                try:
                    out.append(float(parts[1]))
                except ValueError:
                    pass
    return out


def pose(inp):
    model = osim.Model(inp["model"])
    state = model.initSystem()
    cs = model.getCoordinateSet()
    out = []
    for p in inp.get("poses", []):
        for i in range(cs.getSize()):
            c = cs.get(i)
            v = p.get(c.getName(), c.getDefaultValue())
            if not c.isConstrained(state):
                c.setValue(state, v, False)
        model.assemble(state)
        model.realizePosition(state)
        o = {"bodies": {}, "markers": {}, "muscles": {}}
        bs = model.getBodySet()
        for i in range(bs.getSize()):
            b = bs.get(i)
            X = b.getTransformInGround(state)
            o["bodies"][b.getName()] = {"p": [X.p().get(j) for j in range(3)], "R": [[X.R().get(r, c) for c in range(3)] for r in range(3)]}
        ms = model.getMarkerSet()
        for i in range(ms.getSize()):
            g = ms.get(i).getLocationInGround(state)
            o["markers"][ms.get(i).getName()] = [g.get(j) for j in range(3)]
        mus = model.getMuscles()
        for i in range(mus.getSize()):
            o["muscles"][mus.get(i).getName()] = mus.get(i).getLength(state)
        out.append(o)
    return {"poses": out}


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in ("ik", "pose"):
        print("usage: peer.py ik|pose <in.json> <out.json>")
        sys.exit(2)
    quiet()
    try:
        with open(ARGS[0]) as f:
            inp = json.load(f)
        out = ik(inp) if sys.argv[1] == "ik" else pose(inp)
        with open(ARGS[1], "w") as f:
            json.dump(out, f)
    finally:
        os.chdir(HERE)
        shutil.rmtree(WORK, ignore_errors=True)
    if sys.argv[1] == "ik":
        print(f"ik: {len(out['times'])} frames, {len(out['coordinates'])} coordinates")


if __name__ == "__main__":
    main()
