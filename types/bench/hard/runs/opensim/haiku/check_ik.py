# Dev check for tier 5: marker residuals of the IK solution, TS pose vs OpenSim pose, vs measured TRC.
import json, sys, subprocess
import numpy as np
D = "/Users/pieper/slicer/SlicerLive/types/bench/hard/data/opensim/"
ik = json.load(open(sys.argv[1]))
n = len(ik["times"])
poses = [{k: v[i] for k, v in ik["coordinates"].items()} for i in range(n)]
model = D + "subject01_simbody.osim"
json.dump({"model": model, "poses": poses}, open("ikpose_in.json", "w"))
subprocess.run(["deno", "run", "-A", "run.ts", "pose", "ikpose_in.json", "ikpose_ts.json"], check=True, capture_output=True)
subprocess.run(["/private/tmp/claude-501/s/599696981857/scratchpad/hardenv/venv/bin/python", "-I", "ref_pose.py", "ikpose_in.json", "ikpose_os.json"], check=True, capture_output=True)
ts = json.load(open("ikpose_ts.json"))["poses"]; os_ = json.load(open("ikpose_os.json"))["poses"]
# TRC: header row 4 holds marker names (after Frame#, Time), data in mm
lines = open(D + "subject01_walk1.trc").read().splitlines()
names = lines[3].split("\t")[2:]
names = [x for x in names if x.strip()]
rows = [l.split("\t") for l in lines[5:] if l.strip()]
first_frame = int(rows[0][0])
trc = {}
for r in rows:
    t = float(r[1])
    vals = [float(x) if x else np.nan for x in r[2:]]
    trc[round(t, 4)] = vals
# marker columns are triplets X Y Z per marker
def meas(t):
    v = trc[round(t, 4)]
    out = {}
    for i, nm in enumerate(names):
        out[nm.strip()] = np.array(v[3*i:3*i+3]) / 1000.0
    return out
rmsT, rmsO = [], []
for i, t in enumerate(ik["times"]):
    m = meas(t)
    et, eo = [], []
    for k, p in ts[i]["markers"].items():
        if k in m and not np.isnan(m[k]).any():
            et.append(np.linalg.norm(np.array(p) - m[k]))
            eo.append(np.linalg.norm(np.array(os_[i]["markers"][k]) - m[k]))
    rmsT.append(np.sqrt(np.mean(np.square(et)))); rmsO.append(np.sqrt(np.mean(np.square(eo))))
print("TS  rms marker residual (mm) per frame:", np.round(np.array(rmsT)*1000, 3))
print("OS  rms marker residual (mm) per frame:", np.round(np.array(rmsO)*1000, 3))
print("max |TS-OS| marker diff over frames (mm):", max(np.abs(np.array(ts[i]["markers"][k]) - np.array(os_[i]["markers"][k])).max() for i in range(n) for k in ts[i]["markers"]) * 1000)
