# Score extraction against the phantom truth (tier 4 criteria).
import json, sys
import numpy as np
from scipy.spatial import cKDTree
out = json.load(open(sys.argv[1])); truth = json.load(open(sys.argv[2]))
vox = float(sys.argv[3]) if len(sys.argv) > 3 else 0.7
T = np.array(truth["centreline"])
mine = np.array([p for b in out["branches"] for p in b["points"]])
mr = np.array([r for b in out["branches"] for r in b["radii"]])
tree_t = cKDTree(T); tree_m = cKDTree(mine)
dT, _ = tree_m.query(T)   # truth -> mine
dM, iM = tree_t.query(mine)  # mine -> truth
print("truth within 1.5 vox of mine: %.3f" % np.mean(dT <= 1.5 * vox))
print("mine within 1.5 vox of truth: %.3f" % np.mean(dM <= 1.5 * vox))
# radius error on mine within 1.5 voxel of truth
ok = dM <= 1.5 * vox
trad = np.array([0.0] * len(T))
# true radius per centreline sample: from segments
segs = truth["segments"]; nodes = np.array(truth["nodes"])
def true_r(p):
    best = (1e9, 0)
    for s in segs:
        A = nodes[s["a"]]; B = nodes[s["b"]]; AB = B - A
        t = np.clip((p - A) @ AB / (AB @ AB), 0, 1)
        d = np.linalg.norm(p - (A + t * AB))
        if d < best[0]: best = (d, s["radius"])
    return best[1]
rr = np.array([true_r(p) for p in mine[ok]]) if ok.any() else np.array([1.0])
err = np.abs(mr[ok] - rr) / rr
print("mean radius rel error %.3f (median %.3f)" % (err.mean(), np.median(err)))
# outlets
O = np.array(truth["outlets"]); Mo = np.array(out["outlets"])
print("outlets: true", len(O), "mine", len(Mo))
if len(Mo):
    d, _ = cKDTree(Mo).query(O)
    print("true outlets with mine within 2 mm: %d / %d; max nearest %.2f mm" % (np.sum(d < 2.0), len(O), d.max()))
# inlet-region sanity: inlet point near my points
di, _ = tree_m.query(np.array(truth["inlet"]))
print("distance from true inlet node to my centreline %.2f mm" % di)
