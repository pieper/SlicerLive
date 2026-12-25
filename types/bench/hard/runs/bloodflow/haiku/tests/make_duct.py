# Duct test masks. Usage: make_duct.py <Rvox> <circle|ellipse> <out.json> [voxel_mm]
# Writes the flow3d input (mask as uint8 raw) and prints the analytic flow for the continuum shape.
import json, sys, math
import numpy as np
import os
R = float(sys.argv[1]); shape = sys.argv[2]; out = os.path.abspath(sys.argv[3])
dx = float(sys.argv[4]) if len(sys.argv) > 4 else 0.5
n = int(math.ceil(2 * R)) + 6
ax = np.arange(n) - (n - 1) / 2.0
X, Y = np.meshgrid(ax, ax, indexing="ij")
if shape == "circle":
    a = b = R * dx
    m2 = (X ** 2 + Y ** 2) < R ** 2
else:
    a, b = R * dx, 0.6 * R * dx
    m2 = (X / R) ** 2 + (Y / (0.6 * R)) ** 2 < 1.0
nz = 6
mask = np.repeat(m2[:, :, None], nz, axis=2).astype(np.uint8)
mask.transpose(2, 1, 0).tofile(out + ".mask.u8")  # i fastest on disk
G = 2.0e-3; mu = 0.0035
Qex = math.pi * a**3 * b**3 * G / (4 * mu * (a**2 + b**2))
umax = G / (2 * mu * (1 / a**2 + 1 / b**2))
inp = {"mask": {"raw": out + ".mask.u8", "dtype": "uint8", "dims": list(mask.shape),
                "ijkToRAS": [[dx,0,0,0],[0,dx,0,0],[0,0,dx,0],[0,0,0,1]]},
       "voxel": dx, "axis": "k", "bodyForce": G, "viscosity": mu, "density": 0.00106}
json.dump(inp, open(out, "w"))
json.dump({"Qex": Qex, "umax": umax, "a": a, "b": b, "centre": [(n - 1) / 2.0, (n - 1) / 2.0], "dx": dx,
           "mask_area_mm2": float(m2.sum()) * dx * dx, "mask_eq_R_mm": math.sqrt(m2.sum() / math.pi) * dx},
          open(out + ".analytic.json", "w"))
print("analytic Q", Qex, "umax", umax, "mask area eq radius mm", math.sqrt(m2.sum()/math.pi)*dx, "continuum R", a)
