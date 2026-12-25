import json, sys, numpy as np
d = json.load(open(sys.argv[1])); L, w, h = d["size"]; g = np.array(d["gravity"]); 
t, b = (h, w) if abs(g[2]) >= abs(g[1]) else (w, h)
I = b * t**3 / 12; A = w * h
print("theory d=%.6g f=%.6g" % (d["density"] * np.linalg.norm(g) * A * L**4 / (8 * d["E"] * I), 1.875104**2 / (2*np.pi) * np.sqrt(d["E"] * I / (d["density"] * A * L**4))))
