# Compare flow3d output with the analytic continuum solution (cell-centred), shape-aware.
import json, sys
import numpy as np
inp_path, out_path = sys.argv[1], sys.argv[2]
inp = json.load(open(inp_path)); an = json.load(open(inp_path + ".analytic.json"))
out = json.load(open(out_path))
D = inp["mask"]["dims"]; dx = inp["voxel"]
mask = np.fromfile(inp["mask"]["raw"], dtype=np.uint8).reshape(D[::-1]).transpose(2, 1, 0)
vel = np.fromfile(out["velocity"]["raw"], dtype="<f4").reshape(D[::-1]).transpose(2, 1, 0)
ni, nj, nk = D
i = np.arange(ni) - (ni - 1) / 2.0; j = np.arange(nj) - (nj - 1) / 2.0
X, Y = np.meshgrid(i * dx, j * dx, indexing="ij")
a, b = an["a"], an["b"]; G = inp["bodyForce"]; mu = inp["viscosity"]
k = G / (2 * mu * (1 / a**2 + 1 / b**2))
uan = k * np.clip(1 - (X / a) ** 2 - (Y / b) ** 2, 0, None)
fl = mask[:, :, 0] > 0
uk = vel[:, :, nk // 2]
rms = np.sqrt(np.mean((uk[fl] - uan[fl]) ** 2)) / np.max(uan)
print("flowRate", out["flowRate"], "analytic (continuum)", an["Qex"], "rel", out["flowRate"] / an["Qex"] - 1)
print("mask-area flow (uniform-cell)", float(np.sum(uan[fl])) * dx * dx, "rel", out["flowRate"] / (float(np.sum(uan[fl])) * dx * dx) - 1)
print("maxVelocity", out["maxVelocity"], "analytic umax", an["umax"], "rel", out["maxVelocity"]/an["umax"]-1)
print("velocity RMS rel to max (vs continuum)", rms)
