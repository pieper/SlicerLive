# Independent numpy check of the steady solver (R>0 and R=0 outlets) on a generated tree.
import json, math, sys
import numpy as np
sys.path.insert(0, ".")
from make_tree import make_tree
MU = 0.0035
tree = make_tree(7, depth=4)
N = len(tree["nodes"])
rng = np.random.default_rng(3)
outs = [{"node": n, "resistance": float(rng.uniform(0.5, 5)), "pressure": 0.0} for n in tree["outlets"]]
Q = 5000.0
inp = {"tree": tree, "viscosity": MU, "inflow": Q, "outlets": outs}
json.dump(inp, open("steady_in.json", "w"))
G = np.zeros((N, N)); b = np.zeros(N); b[tree["inlet"]] = Q
for s in tree["segments"]:
    g = 1 / (8 * MU * s["length"] / (math.pi * s["radius"] ** 4))
    a, c = s["a"], s["b"]; G[a, a] += g; G[c, c] += g; G[a, c] -= g; G[c, a] -= g
for o in outs:
    g = 1 / o["resistance"]; G[o["node"], o["node"]] += g; b[o["node"]] += g * o["pressure"]
P = np.linalg.solve(G, b)
print("numpy outlet flows", [round(float(1/o["resistance"]*(P[o["node"]]-o["pressure"])),3) for o in outs][:5])
# zero-resistance variant: the same tree with outlet resistance 0 (fixed pressure)
outs0 = [{"node": o["node"], "resistance": 0.0, "pressure": 0.0} for o in outs]
json.dump({"tree": tree, "viscosity": MU, "inflow": Q, "outlets": outs0}, open("steady0_in.json", "w"))
G0 = np.zeros((N, N)); b0 = np.zeros(N); b0[tree["inlet"]] = Q
for s in tree["segments"]:
    g = 1 / (8 * MU * s["length"] / (math.pi * s["radius"] ** 4))
    a, c = s["a"], s["b"]; G0[a, a] += g; G0[c, c] += g; G0[a, c] -= g; G0[c, a] -= g
for o in outs0:
    n = o["node"]; G0[n, :] = 0; G0[n, n] = 1; b0[n] = 0.0
P0 = np.linalg.solve(G0, b0)
np.save("steady0_ref_P.npy", P0)
