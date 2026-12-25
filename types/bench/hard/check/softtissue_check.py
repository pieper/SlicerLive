# Hidden checker for the softtissue task.  python softtissue_check.py <model> ...
import json, os, sys, math, subprocess
import numpy as np
from common import *
WORK = f"{HERE}/work/softtissue"; os.makedirs(WORK, exist_ok=True)
T = "softtissue"
BEAMS = [  # size, E, nu, density, gravity
    dict(size=[0.2, 0.02, 0.02], E=5e4, nu=0.3, density=1000.0, gravity=[0, 0, -0.05], fixed="x0"),
    dict(size=[0.3, 0.03, 0.02], E=1e5, nu=0.2, density=1100.0, gravity=[0, -0.05, 0], fixed="x0"),
]
MODAL = [BEAMS[0], dict(size=[0.25, 0.04, 0.02], E=8e4, nu=0.25, density=1050.0, gravity=[0, 0, -0.05], fixed="x0")]
STRETCH = [dict(size=[0.1, 0.02, 0.02], E=3e4, nu=0.35, strain=0.005), dict(size=[0.12, 0.03, 0.02], E=1e5, nu=0.2, strain=0.002)]
DYN = dict(size=[0.2, 0.02, 0.02], cells=[20, 2, 2], E=5e4, nu=0.3, density=1000.0, gravity=[0, 0, -0.5], damping=2.0, dt=2e-4, steps=2000, fixed="x0")
def label_case():
    dims, sp, R = [24, 24, 20], 0.002, 8.0
    k, j, i = np.mgrid[0:dims[2], 0:dims[1], 0:dims[0]]
    lab = (((i + .5 - 12) ** 2 + (j + .5 - 12) ** 2 + (k + .5 - 10) ** 2) < R * R).astype(np.uint8)
    p = f"{WORK}/label.raw"; lab.tofile(p)
    return dict(dims=dims, spacing=[sp] * 3, labels=p, E=2e4, nu=0.45, density=1000.0, gravity=[0, 0, -9.81], groundZ=-0.004, damping=10.0, dt=5e-5, steps=10000), int(lab.sum()) * sp ** 3, sp

def hdim(c):  # beam dimension along gravity
    g = np.abs(c["gravity"]); return c["size"][int(np.argmax(g))], float(np.max(g))
def within(v, ref, tol):
    try: return math.isfinite(float(v)) and abs(float(v) - ref) <= tol * abs(ref)
    except Exception: return False
def num(v):
    try: return float(f"{float(v):.4g}")
    except Exception: return None

def impl(model, which):
    run = (lambda verb, inp, tag: run_py(T, model, "sim.py", verb, inp, WORK, tag)) if which == "warp" else (lambda verb, inp, tag: run_ts(T, model, verb, inp, WORK, tag))
    res = {}
    ok, det = [], []
    for n, c in enumerate(BEAMS):
        h, g = hdim(c); L = c["size"][0]; ref = 1.5 * c["density"] * g * L ** 4 / (c["E"] * h * h)
        o, note, s = run("static", c, f"static{n}"); v = (o or {}).get("tipDeflection")
        ok.append(within(v, ref, 0.10)); det.append({"got": num(v), "theory": num(ref), "secs": round(s), "note": note[-200:] if o is None else ""})
    res["1 static"] = {"score": float(np.mean(ok)), "cases": det}
    ok, det = [], []
    for n, c in enumerate(MODAL):
        h = min(c["size"][1:]); L = c["size"][0]; ref = 1.875 ** 2 / (2 * math.pi) * math.sqrt(c["E"] * h * h / (12 * c["density"] * L ** 4))
        o, note, s = run("modal", c, f"modal{n}"); v = (o or {}).get("frequencyHz")
        ok.append(within(v, ref, 0.10)); det.append({"got": num(v), "theory": num(ref), "secs": round(s), "note": note[-200:] if o is None else ""})
    res["2 modal"] = {"score": float(np.mean(ok)), "cases": det}
    ok, det = [], []
    for n, c in enumerate(STRETCH):
        o, note, s = run("stretch", c, f"stretch{n}"); o2 = o or {}
        try: pr = -float(o2.get("lateralStrain")) / c["strain"]
        except Exception: pr = None
        a = within(pr, c["nu"], 0.02); b = within(o2.get("axialStress"), c["E"] * c["strain"], 0.02)
        ok.append(a and b); det.append({"poisson": num(pr), "nu": c["nu"], "stress": num(o2.get("axialStress")), "theory": c["E"] * c["strain"], "secs": round(s), "note": note[-200:] if o is None else ""})
    res["3 stretch"] = {"score": float(np.mean(ok)), "cases": det}
    o, note, s = run("dynamic", DYN, "dyn"); res["_dyn"] = (o or {}).get("positions"); res["_dynnote"] = (note[-200:] if o is None else "") + f" {round(s)}s"
    lc, vox, sp = label_case(); o, note, s = run("label", lc, "label"); o2 = o or {}
    try:
        v0, v1, mz = float(o2["volume0"]), float(o2["volume1"]), float(o2["minZ"]); cz = float(o2["centroid"][2])
        checks = {"volume0": abs(v0 - vox) <= 0.05 * vox, "volume1": abs(v1 - v0) <= 0.05 * v0, "rests": lc["groundZ"] - 0.1 * sp <= mz <= lc["groundZ"] + sp,
                  "centroid": lc["groundZ"] + 4 * sp < cz < lc["groundZ"] + 10 * sp, "finite": all(map(math.isfinite, [v0, v1, mz, cz]))}
        res["5 label"] = {"score": 1.0 if all(checks.values()) else 0.0, **checks, "volume0/voxels": num(v0 / vox), "volume1/volume0": num(v1 / v0), "minZ-ground_mm": num((mz - lc["groundZ"]) * 1000), "nodes": o2.get("nodes"), "tets": o2.get("tets"), "secs": round(s)}
    except Exception as e: res["5 label"] = {"score": 0.0, "error": repr(e)[:100], "note": note[-200:], "secs": round(s)}
    return res

def check(model):
    out = {}
    for which in ("warp", "webgpu"):
        r = impl(model, which); out[which] = r
    a, b = out["warp"].pop("_dyn"), out["webgpu"].pop("_dyn"); na, nb = out["warp"].pop("_dynnote"), out["webgpu"].pop("_dynnote")
    par = {"score": 0.0, "warp": na, "webgpu": nb}
    n = 21 * 3 * 3 * 3
    def good(p): return p is not None and len(p) == n and bool(np.all(np.isfinite(np.array(p, float))))
    par["warpOk"], par["webgpuOk"] = good(a), good(b)
    for name, p in (("warp", a), ("webgpu", b)):
        if good(p):
            P = np.array(p, float).reshape(-1, 3); tip = P[104]; par[f"{name}TipDz_mm"] = num((tip[2] - P[84][2]) * 1000)
    if good(a) and good(b):
        d = float(np.max(np.linalg.norm(np.array(a, float).reshape(-1, 3) - np.array(b, float).reshape(-1, 3), axis=1)))
        moved = abs(par["warpTipDz_mm"]) > 1.0
        par["maxDiff_mm"] = num(d * 1000); par["moved"] = moved; par["score"] = 1.0 if d < 1e-3 * 0.2 and moved else 0.0
    out["4 parity"] = par
    sc = scene(T, model); out["6 scene"] = {"score": 1.0 if sc.get("pass") else 0.0, **{k: v for k, v in sc.items() if k != "pass"}}
    d = rundir(T, model)
    g = subprocess.run(f"grep -l createComputePipeline {d}/*.ts 2>/dev/null | wc -l; grep -c 'wp.kernel' {d}/sim.py 2>/dev/null", shell=True, capture_output=True, text=True).stdout.split()
    out["uses"] = {"tsFilesWithComputePipeline": g[0] if g else None, "warpKernels": g[1] if len(g) > 1 else None}
    return out

if __name__ == "__main__":
    for model in sys.argv[1:]:
        r = check(model); json.dump(r, open(f"{WORK}/result.{model}.json", "w"), indent=1)
        print(model); print(json.dumps(r, indent=1))
