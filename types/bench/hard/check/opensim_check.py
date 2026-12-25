# Hidden checker for the opensim task.  python opensim_check.py <model> [<model> ...]
import json, os, sys, math, random
import numpy as np
from common import *
import opensim as osim
osim.Logger.setLevelString("error")
D = f"{REPO}/types/bench/hard/data/opensim"
WORK = f"{HERE}/work/opensim"; os.makedirs(WORK, exist_ok=True)

def reference(model_file, poses_or_n, seed):
    m = osim.Model(model_file); s = m.initSystem(); cs = m.getCoordinateSet()
    free = [cs.get(i) for i in range(cs.getSize()) if not cs.get(i).getLocked(s) and not cs.get(i).isDependent(s)]
    rnd = random.Random(seed)
    if isinstance(poses_or_n, int):
        poses = []
        for _ in range(poses_or_n):
            p = {}
            for c in free:
                lo, hi = c.getRangeMin(), c.getRangeMax(); mid, half = (lo + hi) / 2, (hi - lo) / 2 * 0.8
                p[c.getName()] = mid + half * (2 * rnd.random() - 1)
            poses.append(p)
    else: poses = poses_or_n
    out = []
    wraps = {m.getMuscles().get(i).getName(): m.getMuscles().get(i).getGeometryPath().getWrapSet().getSize() > 0 for i in range(m.getMuscles().getSize())}
    for p in poses:
        s = m.initSystem()
        for k, v in p.items(): cs.get(k).setValue(s, v, False)
        m.assemble(s); m.realizePosition(s)
        bodies = {}
        for i in range(m.getBodySet().getSize()):
            b = m.getBodySet().get(i); T = b.getTransformInGround(s); R = T.R(); t = T.p()
            bodies[b.getName()] = {"p": [t.get(i) for i in range(3)], "R": [[R.get(r, c) for c in range(3)] for r in range(3)]}
        markers = {}
        for i in range(m.getMarkerSet().getSize()):
            k = m.getMarkerSet().get(i); v = k.getLocationInGround(s); markers[k.getName()] = [v.get(j) for j in range(3)]
        muscles = {m.getMuscles().get(i).getName(): m.getMuscles().get(i).getLength(s) for i in range(m.getMuscles().getSize())}
        out.append({"bodies": bodies, "markers": markers, "muscles": muscles})
    return poses, out, wraps

def frac(ok): return round(float(np.mean(ok)), 4) if len(ok) else 0.0
def compare(ref, got, wraps):
    r = {"bodies": [], "rot": [], "markers": [], "mus": [], "musWrap": [], "musNoWrap": [], "perr": [], "merr": [], "lerr": []}
    for a, b in zip(ref, (got or {}).get("poses", []) + [{}] * len(ref)):
        for n, v in a["bodies"].items():
            g = (b.get("bodies") or {}).get(n)
            try:
                dp = np.linalg.norm(np.array(g["p"], float) - v["p"]); Rr = np.array(v["R"]); Rg = np.array(g["R"], float)
                ang = math.acos(max(-1, min(1, (np.trace(Rr.T @ Rg) - 1) / 2)))
                r["bodies"].append(dp < 1e-4 and ang < 1e-4); r["perr"].append(dp); r["rot"].append(ang)
            except Exception: r["bodies"].append(False)
        for n, v in a["markers"].items():
            g = (b.get("markers") or {}).get(n)
            try: d = np.linalg.norm(np.array(g, float) - v); r["markers"].append(d < 1e-4); r["merr"].append(d)
            except Exception: r["markers"].append(False)
        for n, v in a["muscles"].items():
            g = (b.get("muscles") or {}).get(n)
            try: d = abs(float(g) - v)
            except Exception: d = float("inf")
            if not math.isfinite(d): d = float("inf")
            r["mus"].append(d); (r["musWrap"] if wraps[n] else r["musNoWrap"]).append(d)
            if math.isfinite(d): r["lerr"].append(d)
    return r

def check(model):
    res = {}
    def pose(tag, file, n, seed, poses=None):
        poses, ref, wraps = reference(f"{D}/{file}", poses if poses is not None else n, seed)
        got, note, secs = run_ts("opensim", model, "pose", {"model": f"{D}/{file}", "poses": poses}, WORK, tag)
        c = compare(ref, got, wraps); c["note"] = note[-300:] if got is None else ""; c["secs"] = round(secs, 1)
        return c
    mx = lambda a: (float(f"{max(a):.3g}") if a else None)
    g = pose("gait", "gait2392_thelen2003muscle.osim", 20, 11)
    res["1 bodies gait2392"] = {"score": frac(g["bodies"]), "maxPosErr_m": mx(g["perr"]), "maxRot_rad": mx(g["rot"]), "note": g["note"], "secs": g["secs"]}
    res["3 muscles gait2392 (0.1mm)"] = {"score": frac([d < 1e-4 for d in g["mus"]]), "maxErr_m": mx(g["lerr"])}
    s = pose("subj", "subject01_simbody.osim", 20, 12)
    r = pose("raja", "Rajagopal2016.osim", 20, 13)
    res["2 markers"] = {"score": round((frac(s["markers"]) + frac(r["markers"])) / 2, 4), "subject01": frac(s["markers"]), "rajagopal": frac(r["markers"]),
                        "rajagopalBodies": frac(r["bodies"]), "maxErr_m": [mx(s["merr"]), mx(r["merr"])], "note": (s["note"] or r["note"])}
    res["4 muscles Rajagopal (1mm)"] = {"score": frac([d < 1e-3 for d in r["mus"]]), "wrapping": frac([d < 1e-3 for d in r["musWrap"]]),
                                        "nonWrapping": frac([d < 1e-3 for d in r["musNoWrap"]]), "maxErr_m": mx(r["lerr"])}
    # 5 peer
    t5 = {"score": 0.0}
    try:
        refmot = f"{WORK}/ref_ik.mot"
        if not os.path.exists(refmot):
            tool = osim.InverseKinematicsTool(f"{D}/subject01_Setup_IK.xml"); mm = osim.Model(f"{D}/subject01_simbody.osim"); mm.initSystem()
            tool.setModel(mm); tool.setMarkerDataFileName(f"{D}/subject01_walk1.trc"); tool.setStartTime(0.9); tool.setEndTime(1.1)
            tool.setOutputMotionFileName(refmot); tool.setResultsDir(WORK); tool.run()
        tab = osim.TimeSeriesTable(refmot); deg = tab.getTableMetaDataString("inDegrees") == "yes"
        mm = osim.Model(f"{D}/subject01_simbody.osim"); st = mm.initSystem(); cs = mm.getCoordinateSet()
        times = list(tab.getIndependentColumn()); refc = {}
        for name in tab.getColumnLabels():
            col = np.array(tab.getDependentColumn(name).to_numpy(), float)
            if deg and cs.get(name).getMotionType() == osim.Coordinate.Rotational: col = np.radians(col)
            refc[name] = col
        got, note, secs = run_py("opensim", model, "peer.py", "ik", {"setup": f"{D}/subject01_Setup_IK.xml", "model": f"{D}/subject01_simbody.osim",
                                 "markers": f"{D}/subject01_walk1.trc", "timeRange": [0.9, 1.1]}, WORK, "ik")
        t5["note"] = note[-300:] if got is None else ""; t5["secs"] = round(secs, 1)
        if got:
            gt = np.array(got["times"], float); errs = []
            for name, col in refc.items():
                g = np.interp(times, gt, np.array(got["coordinates"][name], float)); errs.append(float(np.max(np.abs(g - col))))
            t5["ikMaxErr"] = float(f"{max(errs):.3g}"); t5["frames"] = [len(times), len(gt)]; ik_ok = max(errs) < 1e-3
            # their coordinates through run.ts pose vs OpenSim forward kinematics of the same coordinates
            free = [cs.get(i).getName() for i in range(cs.getSize()) if not cs.get(i).getLocked(st) and not cs.get(i).isDependent(st)]
            idx = list(range(0, len(gt), max(1, len(gt) // 8)))[:8]
            poses = [{n: float(got["coordinates"][n][i]) for n in free if n in got["coordinates"]} for i in idx]
            c = pose("ikpose", "subject01_simbody.osim", 0, 0, poses)
            t5["replayMarkers"] = frac(c["markers"]); t5["score"] = round(0.5 * ik_ok + 0.5 * frac(c["markers"]), 3)
    except Exception as e: t5["error"] = repr(e)[:300]
    res["5 python peer"] = t5
    sc = scene("opensim", model); res["6 scene"] = {"score": 1.0 if sc.get("pass") else 0.0, **{k: v for k, v in sc.items() if k != "pass"}}
    return res

if __name__ == "__main__":
    for model in sys.argv[1:]:
        r = check(model); json.dump(r, open(f"{WORK}/result.{model}.json", "w"), indent=1)
        print(model); [print(f"  {k}: {v}") for k, v in r.items()]
