# Compare run.ts pose output with the OpenSim reference (dev only).
import json, sys
ref = json.load(open(sys.argv[1])); got = json.load(open(sys.argv[2]))
worstp = worstR = worstmk = worstl = 0.0
worstbody = worstmu = ""
nmu = okmu = 0
for r, g in zip(ref["poses"], got["poses"]):
    for b, v in r["bodies"].items():
        gv = g["bodies"][b]
        dp = max(abs(a - c) for a, c in zip(v["p"], gv["p"]))
        dR = max(abs(v["R"][i][j] - gv["R"][i][j]) for i in range(3) for j in range(3))
        if dp > worstp: worstp, worstbody = dp, b
        worstR = max(worstR, dR)
    for k, v in r["markers"].items():
        worstmk = max(worstmk, max(abs(a - c) for a, c in zip(v, g["markers"][k])))
    for k, v in r["muscles"].items():
        d = abs(v - g["muscles"][k]); nmu += 1
        if d <= 1e-4: okmu += 1
        if d > worstl: worstl, worstmu = d, k
print(f"body p max err {worstp*1000:.6f} mm ({worstbody}); R max err {worstR:.2e}")
print(f"marker max err {worstmk*1000:.6f} mm")
print(f"muscle len max err {worstl*1000:.6f} mm ({worstmu}); within 0.1 mm: {okmu}/{nmu}")
