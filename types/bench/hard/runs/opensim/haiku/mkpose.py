# Make random pose inputs inside coordinate ranges (independent coordinates only).
import json, random, sys, opensim as osim
model_path, out_path, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
random.seed(int(sys.argv[4]) if len(sys.argv) > 4 else 1)
m = osim.Model(model_path)
m.initSystem()
cs = m.getCoordinateSet()
names, rng = [], []
dep = set()
for i in range(m.getConstraintSet().getSize()):
    c = osim.CoordinateCouplerConstraint.safeDownCast(m.getConstraintSet().get(i))
    if c is not None:
        dep.add(c.getDependentCoordinateName())
for i in range(cs.getSize()):
    c = cs.get(i)
    if c.getName() in dep: continue
    names.append(c.getName()); rng.append((c.getRangeMin(), c.getRangeMax()))
poses = []
for _ in range(n):
    poses.append({k: random.uniform(lo, hi) for k, (lo, hi) in zip(names, rng)})
json.dump({"model": model_path, "poses": poses}, open(out_path, "w"))
print("wrote", out_path, len(poses), "poses", len(names), "coords")
