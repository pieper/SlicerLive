# Development reference: same contract as `run.ts pose`, computed with OpenSim 4.6.
import json, sys, opensim as osim
inp = json.load(open(sys.argv[1]))
m = osim.Model(inp["model"])
s = m.initSystem()
bodies = [m.getBodySet().get(i) for i in range(m.getBodySet().getSize())]
markers = [m.getMarkerSet().get(i) for i in range(m.getMarkerSet().getSize())]
muscles = [m.getMuscles().get(i) for i in range(m.getMuscles().getSize())]
coords = {m.getCoordinateSet().get(i).getName(): m.getCoordinateSet().get(i) for i in range(m.getCoordinateSet().getSize())}
out = {"poses": []}
for pose in inp["poses"]:
    for name, c in coords.items():
        pass
    for name, v in pose.items():
        coords[name].setValue(s, float(v), True)
    m.assemble(s)
    m.realizePosition(s)
    res = {"bodies": {}, "markers": {}, "muscles": {}}
    for b in bodies:
        T = b.getTransformInGround(s)
        R = T.R()
        p = T.p()
        res["bodies"][b.getName()] = {"p": [p[i] for i in range(3)], "R": [[R.get(i, j) for j in range(3)] for i in range(3)]}
    for mk in markers:
        x = mk.getLocationInGround(s)
        res["markers"][mk.getName()] = [x[i] for i in range(3)]
    for mu in muscles:
        res["muscles"][mu.getName()] = mu.getLength(s)
    out["poses"].append(res)
json.dump(out, open(sys.argv[2], "w"))
print("wrote", sys.argv[2], len(out["poses"]))
