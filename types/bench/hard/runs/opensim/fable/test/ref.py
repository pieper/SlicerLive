# Reference generator: random poses through OpenSim -> in.json + ref.json
import sys, json, random, opensim as osim
model_path, n, seed, out_prefix = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
osim.Logger.setLevelString('error')
m = osim.Model(model_path)
s = m.initSystem()
rng = random.Random(seed)
cs = m.getCoordinateSet()
dep = set()
cons = m.getConstraintSet()
for i in range(cons.getSize()):
    c = osim.CoordinateCouplerConstraint.safeDownCast(cons.get(i))
    if c: dep.add(c.getDependentCoordinateName())
poses, outs = [], []
frac = float(sys.argv[5]) if len(sys.argv) > 5 else 1.0
for k in range(n):
    pose = {}
    for i in range(cs.getSize()):
        c = cs.get(i)
        if c.getName() in dep: continue
        if k == 0: continue  # default pose
        lo, hi = c.getRangeMin(), c.getRangeMax()
        mid, half = (lo+hi)/2, (hi-lo)/2*frac
        v = rng.uniform(mid-half, mid+half)
        pose[c.getName()] = v
    for i in range(cs.getSize()):
        c = cs.get(i)
        if c.getName() in pose:
            was = c.getLocked(s)
            c.setLocked(s, False)
            c.setValue(s, pose[c.getName()], False)
    m.assemble(s)
    m.realizePosition(s)
    o = {"bodies": {}, "markers": {}, "muscles": {}, "coords": {}}
    for i in range(cs.getSize()):
        o["coords"][cs.get(i).getName()] = cs.get(i).getValue(s)
    bs = m.getBodySet()
    for i in range(bs.getSize()):
        b = bs.get(i); X = b.getTransformInGround(s)
        p = X.p(); R = X.R()
        o["bodies"][b.getName()] = {"p": [p.get(j) for j in range(3)], "R": [[R.get(r, c) for c in range(3)] for r in range(3)]}
    ms = m.getMarkerSet()
    for i in range(ms.getSize()):
        mk = ms.get(i); p = mk.getLocationInGround(s)
        o["markers"][mk.getName()] = [p.get(j) for j in range(3)]
    mus = m.getMuscles()
    for i in range(mus.getSize()):
        mu = mus.get(i)
        o["muscles"][mu.getName()] = mu.getLength(s)
    poses.append(pose); outs.append(o)
json.dump({"model": model_path, "poses": poses}, open(out_prefix + ".in.json", "w"))
json.dump({"poses": outs}, open(out_prefix + ".ref.json", "w"))
