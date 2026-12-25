# Feed peer.py ik output through run.ts pose and compare model markers with the measured .trc markers.
import json, math, subprocess, sys, os
here = os.path.dirname(os.path.abspath(__file__))
inp = json.load(open(os.path.join(here, "ik.in.json"))); out = json.load(open(os.path.join(here, "ik.out.json")))
names = list(out["coordinates"])
poses = [{n: out["coordinates"][n][k] for n in names} for k in range(len(out["times"]))]
json.dump({"model": inp["model"], "poses": poses}, open(os.path.join(here, "ikpose.in.json"), "w"))
subprocess.run(["deno", "run", "-A", "--unstable-webgpu", os.path.join(here, "..", "run.ts"), "pose", os.path.join(here, "ikpose.in.json"), os.path.join(here, "ikpose.out.json")], check=True)
res = json.load(open(os.path.join(here, "ikpose.out.json")))["poses"]
lines = open(inp["markers"]).read().splitlines()
labels = [x for x in lines[3].split("\t")[2:] if x.strip()]
meas = {}
for l in lines[5:]:
    p = l.split()
    if len(p) > 2: meas[round(float(p[1]), 3)] = [float(x) / 1000 for x in p[2:]]
import re
setup = open(inp["setup"]).read()
applied = set(m.group(1) for m in re.finditer(r'<IKMarkerTask name="([^"]+)">(?:(?!</IKMarkerTask>).)*?<apply>\s*true', setup, re.S))
worst = 0
for k, t in enumerate(out["times"]):
    row = meas[round(t, 3)]; se = 0; n = 0; mx = 0
    for i, lab in enumerate(labels):
        if lab in res[k]["markers"] and lab in applied:
            d = math.dist(res[k]["markers"][lab], row[3 * i:3 * i + 3]); se += d * d; n += 1; mx = max(mx, d)
    rms = math.sqrt(se / n)
    ref = out["markerErrors"]["rms"][k]
    worst = max(worst, abs(rms - ref))
    if k % 10 == 0: print(f"t={t:.3f} n={n} rms(run.ts)={rms:.6f} rms(OpenSim)={ref:.6f} max={mx:.5f} vs {out['markerErrors']['max'][k]:.5f}")
print("largest |rms difference|", worst)
