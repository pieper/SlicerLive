import json, sys, numpy as np
n = sys.argv[1]; d = json.load(open(f"{sys.argv[2]}/{n}.json"))
a = np.array(json.load(open(f"{sys.argv[2]}/{n}.warp.json"))["positions"]).reshape(-1, 3)
b = np.array(json.load(open(f"{sys.argv[2]}/{n}.gpu.json"))["positions"]).reshape(-1, 3)
L = d["size"][0]
print(n, "max diff / L = %.3g (limit 1e-3)" % (np.abs(a - b).max() / L), "finite", np.isfinite(a).all() and np.isfinite(b).all(), "tip", a[-1])
