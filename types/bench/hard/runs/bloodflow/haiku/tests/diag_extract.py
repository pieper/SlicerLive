# Per-segment coverage diagnostics for extraction (dev aid).
import json, sys
import numpy as np
from scipy.spatial import cKDTree
out = json.load(open(sys.argv[1])); t = json.load(open(sys.argv[2])); vox = 0.7
mine = np.array([p for b in out["branches"] for p in b["points"]])
tm = cKDTree(mine)
nodes = np.array(t["nodes"])
for s in t["segments"]:
    A = nodes[s["a"]]; B = nodes[s["b"]]
    ts = np.linspace(0, 1, 30)
    P = A + ts[:, None] * (B - A)
    d, _ = tm.query(P)
    print("seg %2d->%2d r=%.2f L=%.1f  covered %.2f  maxgap %.2f" % (s["a"], s["b"], s["radius"], s["length"], np.mean(d <= 1.5 * vox), d.max()))
print("branches", len(out["branches"]), "outlets", len(out["outlets"]))
for b in out["branches"]:
    p = np.array(b["points"]); L = np.sum(np.linalg.norm(np.diff(p, axis=0), axis=1))
    print("branch n=%d len=%.1f r0=%.2f end=%s" % (len(p), L, b["radii"][0], np.round(p[-1], 1)))
