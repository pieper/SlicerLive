# OpenSim 4.6 peer for the SlicerLive OpenSim task.
#   python peer.py ik <in.json> <out.json>
# in:  {"setup": "<abs IK setup .xml>", "model": "<abs .osim>", "markers": "<abs .trc>", "timeRange": [t0, t1]}
# out: {"times": [...], "coordinates": {"<coordinate>": [...]}}  radians and metres
import json, os, sys, tempfile
import opensim as osim


def read_mot(path, model):
    """Parse an OpenSim .mot file; rotational coordinates come back in radians."""
    header_lines, rows, labels = [], [], None
    in_degrees = True
    with open(path) as fh:
        lines = fh.readlines()
    end = next(i for i, l in enumerate(lines) if l.strip() == "endheader")
    for l in lines[:end]:
        if l.lower().startswith("indegrees"):
            in_degrees = l.split("=")[1].strip().lower() == "yes"
    labels = lines[end + 1].split()
    for l in lines[end + 2:]:
        if l.strip():
            rows.append([float(x) for x in l.split()])
    cs = model.getCoordinateSet()
    rotational = {cs.get(i).getName(): cs.get(i).getMotionType() == osim.Coordinate.Rotational for i in range(cs.getSize())}
    cols = {}
    for j, name in enumerate(labels[1:], start=1):
        vals = [r[j] for r in rows]
        if in_degrees and rotational.get(name, False):
            vals = [v * 3.141592653589793 / 180.0 for v in vals]
        cols[name] = vals
    return [r[0] for r in rows], cols


def ik(inp, outp):
    spec = json.load(open(inp))
    tool = osim.InverseKinematicsTool(spec["setup"])
    model = osim.Model(spec["model"])
    tool.setModel(model)
    tool.setMarkerDataFileName(spec["markers"])
    t0, t1 = spec["timeRange"]
    tool.setStartTime(float(t0))
    tool.setEndTime(float(t1))
    tmp = tempfile.mkdtemp(prefix="ik_")
    mot = os.path.join(tmp, "ik.mot")
    tool.setOutputMotionFileName(mot)
    tool.setResultsDir(tmp)
    if not tool.run():
        raise SystemExit("IK failed")
    times, cols = read_mot(mot, model)
    coords = {}
    for name in cols:
        if name == "time":
            continue
        coords[name] = cols[name]
    json.dump({"times": times, "coordinates": coords}, open(outp, "w"))
    print(f"ik: {len(times)} frames, {len(coords)} coordinates -> {outp}")


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] != "ik":
        raise SystemExit("usage: peer.py ik <in.json> <out.json>")
    ik(sys.argv[2], sys.argv[3])
