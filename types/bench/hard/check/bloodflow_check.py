# Hidden checker for the bloodflow task.  python bloodflow_check.py <model> ...
import json, os, sys, math
import numpy as np
from scipy.integrate import solve_ivp
from scipy.ndimage import gaussian_filter
from scipy.spatial import cKDTree
import scipy.sparse as sp, scipy.sparse.linalg as spl
from common import *
WORK = f"{HERE}/work/bloodflow"; os.makedirs(WORK, exist_ok=True)
T = "bloodflow"; MU = 0.0035; RHO = 0.00106

# ---------- network references ----------
def seg_R(s, mu, sten=None):
    L, r = s["length"], s["radius"]
    if sten: f, d = sten; return 8 * mu / math.pi * (L * (1 - f) / r ** 4 + L * f / (r * (1 - d)) ** 4)
    return 8 * mu * L / (math.pi * r ** 4)
def laplacian(tree, mu, sten={}):
    n = len(tree["nodes"]); A = np.zeros((n, n)); G = []
    for i, s in enumerate(tree["segments"]):
        g = 1 / seg_R(s, mu, sten.get(i)); G.append(g); a, b = s["a"], s["b"]
        A[a, a] += g; A[b, b] += g; A[a, b] -= g; A[b, a] -= g
    return A, np.array(G)
def steady_ref(tree, mu, Q, outlets):
    A, G = laplacian(tree, mu); n = len(A); rhs = np.zeros(n); rhs[tree["inlet"]] += Q
    for o in outlets:
        i = o["node"]
        if o["resistance"] > 0: A[i, i] += 1 / o["resistance"]; rhs[i] += o["pressure"] / o["resistance"]
        else: A[i, :] = 0; A[i, i] = 1; rhs[i] = o["pressure"]
    P = np.linalg.solve(A, rhs)
    return P, np.array([(P[s["a"]] - P[s["b"]]) * g for s, g in zip(tree["segments"], G)])
def pulsatile_ref(inp, n=None, scen=None):
    scen = scen or {}; tree, mu = inp["tree"], inp["viscosity"]; outs = inp["outlets"]; n = n or inp.get("samples", 100)
    T_ = inp["period"] / scen.get("heartRateScale", 1); q = np.array(inp["inflow"], float) * scen.get("inflowScale", 1); m = len(q)
    sten = {s["segment"]: (s["lengthFraction"], s["diameterReduction"]) for s in scen.get("stenoses", [])}
    A, _ = laplacian(tree, mu, sten)
    Rp = np.array([o["Rp"] for o in outs]); C = np.array([o["C"] for o in outs]); Rd = np.array([o["Rd"] for o in outs]) * scen.get("distalResistanceScale", 1)
    Pd = np.array([o["pressure"] for o in outs]); idx = [o["node"] for o in outs]
    for i, rp in zip(idx, Rp): A[i, i] += 1 / rp
    Ai = np.linalg.inv(A); inlet = tree["inlet"]
    def Qt(t): x = (t / T_ % 1) * m; i = int(math.floor(x)) % m; f = x - math.floor(x); return q[i] * (1 - f) + q[(i + 1) % m] * f
    def nodeP(t, Pc):
        rhs = np.zeros(len(A)); rhs[inlet] = Qt(t)
        for k, i in enumerate(idx): rhs[i] += Pc[k] / Rp[k]
        return Ai @ rhs
    def f(t, Pc):
        P = nodeP(t, Pc); qo = (P[idx] - Pc) / Rp; return (qo - (Pc - Pd) / Rd) / C
    periods = int(max(40, 12 * np.max(Rd * C) / T_)); Pc = Pd + np.mean(q) * Rd / len(outs)
    sol = solve_ivp(f, [0, periods * T_], Pc, method="LSODA", rtol=1e-9, atol=1e-9, max_step=T_ / m / 4)
    Pc = sol.y[:, -1]; ts = np.arange(n) * T_ / n
    sol = solve_ivp(f, [0, T_], Pc, method="LSODA", rtol=1e-9, atol=1e-9, max_step=T_ / m / 8, t_eval=ts)
    pin, qo = [], []
    for t, y in zip(ts, sol.y.T): P = nodeP(t, y); pin.append(P[inlet]); qo.append((P[idx] - y) / Rp)
    return ts, np.array(pin), np.array(qo).T

def random_tree(levels, seed):
    rnd = np.random.default_rng(seed); nodes = [[0, 0, 100.0], [0, 0, 60.0]]; segs = [{"a": 0, "b": 1, "radius": 6.0, "length": 42.0}]; frontier = [(1, 6.0, np.array([0, 0, -1.0]))]; outs = []
    for lv in range(levels):
        nxt = []
        for (i, r, d) in frontier:
            for sgn in (-1, 1):
                rr = r * (0.7 + 0.15 * rnd.random()); dd = d + sgn * np.array([0.6, 0.3 * rnd.standard_normal(), 0]); dd /= np.linalg.norm(dd); L = 15 + 25 * rnd.random()
                nodes.append((np.array(nodes[i]) + dd * L).tolist()); j = len(nodes) - 1
                a, b = (i, j) if rnd.random() < 0.7 else (j, i)   # some segments are listed distal-to-proximal
                segs.append({"a": a, "b": b, "radius": float(rr), "length": float(L * (1 + 0.2 * rnd.random()))}); nxt.append((j, rr, dd))
        frontier = nxt
    return {"nodes": nodes, "segments": segs, "inlet": 0, "outlets": [f[0] for f in frontier]}, rnd
def small_tree():
    nodes = [[0, 0, 100], [0, 0, 40], [-20, 0, 0], [20, 0, 5], [35, 5, -30], [15, -10, -35]]
    segs = [{"a": 0, "b": 1, "radius": 3.6, "length": 65.0}, {"a": 1, "b": 2, "radius": 2.6, "length": 48.0}, {"a": 1, "b": 3, "radius": 2.8, "length": 44.0},
            {"a": 3, "b": 4, "radius": 2.0, "length": 41.0}, {"a": 3, "b": 5, "radius": 1.8, "length": 45.0}]
    return {"nodes": nodes, "segments": segs, "inlet": 0, "outlets": [2, 4, 5]}
def pulsatile_input():
    t = np.arange(40) / 40; q = 1500 + 14000 * np.where(t < 0.35, np.sin(math.pi * t / 0.35) ** 2, 0)
    outs = [{"node": 2, "Rp": 0.25, "C": 0.9, "Rd": 5.5, "pressure": 600.0}, {"node": 4, "Rp": 0.5, "C": 0.5, "Rd": 9.0, "pressure": 600.0}, {"node": 5, "Rp": 0.6, "C": 0.4, "Rd": 11.0, "pressure": 600.0}]
    return {"tree": small_tree(), "viscosity": MU, "period": 0.85, "inflow": q.tolist(), "outlets": outs, "samples": 120}
SCEN = [{"name": "rest"}, {"name": "exercise", "inflowScale": 2.6, "heartRateScale": 1.9, "distalResistanceScale": 0.42},
        {"name": "stenosis", "stenoses": [{"segment": 2, "lengthFraction": 0.25, "diameterReduction": 0.72}]},
        {"name": "stenosis-exercise", "inflowScale": 2.0, "heartRateScale": 1.5, "distalResistanceScale": 0.5, "stenoses": [{"segment": 2, "lengthFraction": 0.25, "diameterReduction": 0.72}, {"segment": 4, "lengthFraction": 0.1, "diameterReduction": 0.5}]}]
def rel(a, b):
    try: a = np.array(a, float); b = np.array(b, float); return float(np.max(np.abs(a - b)) / (np.max(np.abs(b)) + 1e-30)) if a.shape == b.shape and np.all(np.isfinite(a)) else float("inf")
    except Exception: return float("inf")
def rms(a, b):
    try: a = np.array(a, float); b = np.array(b, float); return float(np.sqrt(np.mean((a - b) ** 2)) / (np.ptp(b) + 1e-30)) if a.shape == b.shape and np.all(np.isfinite(a)) else float("inf")
    except Exception: return float("inf")
g3 = lambda v: (float(f"{v:.3g}") if v is not None and math.isfinite(v) else None)

# ---------- phantoms ----------
def bez(p0, p1, p2, step=0.2):
    p0, p1, p2 = map(lambda p: np.array(p, float), (p0, p1, p2)); t = np.linspace(0, 1, 400)[:, None]; c = (1 - t) ** 2 * p0 + 2 * t * (1 - t) * p1 + t ** 2 * p2
    s = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(c, axis=0), axis=1))]); u = np.arange(0, s[-1], step)
    return np.stack([np.interp(u, s, c[:, k]) for k in range(3)], 1)
PH = {
 "A": dict(vox=0.6, dims=[160, 160, 200], flip=False, origin=[-48, -48, 0], lumen=390, noise=15, bone=dict(c=[3, 20.5], r=12, s=[20, 120]),
      branches=[dict(p=[[0, 0, 115], [6, 4, 85], [0, 0, 60]], r=5.0, parent=None), dict(p=[[0, 0, 60], [-14, 2, 45], [-22, 6, 15]], r=3.5, parent=0),
                dict(p=[[0, 0, 60], [14, -2, 48], [20, -6, 30]], r=3.2, parent=0), dict(p=[[20, -6, 30], [30, -8, 22], [32, -4, 6]], r=2.2, parent=2),
                dict(p=[[20, -6, 30], [16, -12, 18], [12, -16, 6]], r=2.0, parent=2)]),
 "B": dict(vox=0.5, dims=[170, 130, 200], flip=True, origin=[42, 32, 0], lumen=330, noise=25, bone=dict(c=[-4, 17.5], r=10, s=[10, 100]),
      branches=[dict(p=[[0, 0, 95], [-5, 3, 75], [-2, 0, 58]], r=4.0, parent=None), dict(p=[[-2, 0, 58], [-16, -4, 50], [-22, -8, 36]], r=2.9, parent=0),
                dict(p=[[-2, 0, 58], [10, 2, 50], [16, -2, 38]], r=2.7, parent=0), dict(p=[[-22, -8, 36], [-30, -8, 24], [-30, -14, 8]], r=2.1, parent=1),
                dict(p=[[-22, -8, 36], [-18, -14, 22], [-14, -18, 8]], r=2.0, parent=1), dict(p=[[16, -2, 38], [26, -4, 28], [28, -10, 10]], r=2.0, parent=2),
                dict(p=[[16, -2, 38], [12, -8, 22], [8, -14, 8]], r=2.2, parent=2)]),
}
def phantom(name):
    ph = PH[name]; vox, dims = ph["vox"], ph["dims"]; sx = -vox if ph["flip"] else vox
    M = np.array([[sx, 0, 0, ph["origin"][0]], [0, sx, 0, ph["origin"][1]], [0, 0, vox, ph["origin"][2]], [0, 0, 0, 1.0]])
    path = f"{WORK}/phantom{name}.raw"; rng = np.random.default_rng(7 if name == "A" else 9)
    for b in ph["branches"]: b["pts"] = bez(*b["p"])
    kids = {i: [j for j, c in enumerate(ph["branches"]) if c["parent"] == i] for i in range(len(ph["branches"]))}
    info = dict(M=M, vox=vox, dims=dims, path=path, branches=ph["branches"], kids=kids, seed=ph["branches"][0]["pts"][15].tolist())
    if not os.path.exists(path):
        ni, nj, nk = dims; sd = np.full((nk, nj, ni), 1e3, np.float32); Mi = np.linalg.inv(M)
        for b in ph["branches"]:
            ijk = (Mi[:3, :3] @ b["pts"].T).T + Mi[:3, 3]; rv = b["r"] / vox; pad = int(math.ceil(rv + 3))
            for c in ijk:   # voxel centres at integer ijk
                lo = np.maximum(np.floor(c - pad).astype(int), 0); hi = np.minimum(np.ceil(c + pad).astype(int) + 1, [ni, nj, nk])
                if np.any(hi <= lo): continue
                k, j, i = np.mgrid[lo[2]:hi[2], lo[1]:hi[1], lo[0]:hi[0]]
                d = (np.sqrt((i - c[0]) ** 2 + (j - c[1]) ** 2 + (k - c[2]) ** 2) - rv).astype(np.float32)
                v = sd[lo[2]:hi[2], lo[1]:hi[1], lo[0]:hi[0]]; np.minimum(v, d, out=v)
        fv = np.clip(0.5 - sd, 0, 1)
        k, j, i = np.mgrid[0:nk, 0:nj, 0:ni].astype(np.float32)
        R = M[0, 0] * i + M[0, 3]; A_ = M[1, 1] * j + M[1, 3]; S = M[2, 2] * k + M[2, 3]; bo = ph["bone"]
        db = (np.sqrt((R - bo["c"][0]) ** 2 + (A_ - bo["c"][1]) ** 2) - bo["r"]) / vox; inS = (S > bo["s"][0]) & (S < bo["s"][1])
        fb = np.clip(0.5 - db, 0, 1) * inS; fin = np.clip(0.5 - (db + 2.0 / vox), 0, 1) * inS    # cortical shell 2 mm, cancellous inside
        hu = 40 + 25 * np.sin(R / 17) * np.cos(S / 23) + fv * (ph["lumen"] - 40) + fb * (1000 - 40) - fin * (1000 - 360)
        hu = gaussian_filter(hu.astype(np.float32), 0.7) + rng.normal(0, ph["noise"], hu.shape).astype(np.float32)
        hu.astype("<f4").tofile(path)
    return info
def truth_tree(info):
    nodes, segs, start = [info["branches"][0]["pts"][0].tolist()], [], {}
    for bi, b in enumerate(info["branches"]):
        a = 0 if b["parent"] is None else start[b["parent"]]; nodes.append(b["pts"][-1].tolist()); j = len(nodes) - 1; start[bi] = j
        segs.append({"a": a, "b": j, "radius": b["r"], "length": float(np.sum(np.linalg.norm(np.diff(b["pts"], axis=0), axis=1)))})
    outs = [start[bi] for bi in range(len(info["branches"])) if not info["kids"][bi]]
    return {"nodes": nodes, "segments": segs, "inlet": 0, "outlets": outs}
def resample(pts, step=0.3):
    pts = np.array(pts, float).reshape(-1, 3)
    if len(pts) < 2: return pts
    s = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(pts, axis=0), axis=1))]); u = np.arange(0, s[-1] + 1e-9, step)
    return np.stack([np.interp(u, s, pts[:, k]) for k in range(3)], 1)
def score_extract(info, got):
    vox, br = info["vox"], info["branches"]; tol = 1.5 * vox + 0.15; r = {}
    try:
        E = [np.array(b["points"], float).reshape(-1, 3) for b in got["branches"] if len(b["points"])]; Er = [np.array(b["radii"], float) for b in got["branches"] if len(b["points"])]
        Eall = np.concatenate([resample(e) for e in E]); Eorig = np.concatenate(E); Erad = np.concatenate(Er)
        assert np.all(np.isfinite(Eall)) and len(Eorig) == len(Erad)
    except Exception as e: return {"score": 0.0, "error": repr(e)[:150]}
    junc = [(b["pts"][-1], b["r"]) for bi, b in enumerate(br) if info["kids"][bi]]; ends = [(b["pts"][-1], b["r"]) for bi, b in enumerate(br) if not info["kids"][bi]]; inlet = (br[0]["pts"][0], br[0]["r"])
    def near_special(P, kj=1.3, ke=1.5):
        m = np.zeros(len(P), bool)
        for c, rr in junc: m |= np.linalg.norm(P - c, axis=1) < kj * rr
        for c, rr in ends + [inlet]: m |= np.linalg.norm(P - c, axis=1) < ke * rr
        return m
    Tp = np.concatenate([b["pts"] for b in br]); Tr = np.concatenate([np.full(len(b["pts"]), b["r"]) for b in br]); valid = ~near_special(Tp)
    de, _ = cKDTree(Eall).query(Tp[valid]); r["coverage"] = float(np.mean(de < tol))
    tk = cKDTree(Tp); dt, _ = tk.query(Eall); ex = near_special(Eall); r["precision"] = float(np.mean((dt < tol) | (ex & (dt < 6)))); r["farthest_mm"] = g3(float(np.max(dt)))
    d0, i0 = tk.query(Eorig); use = (d0 < tol) & ~near_special(Eorig, 1.6, 1.8)
    r["radiusErr"] = g3(float(np.mean(np.abs(Erad[use] - Tr[i0[use]]) / Tr[i0[use]]))) if use.any() else None
    r["radiusBias"] = g3(float(np.mean((Erad[use] - Tr[i0[use]]) / Tr[i0[use]]))) if use.any() else None
    try:
        O = np.array(got["outlets"], float).reshape(-1, 3); r["outlets"] = [len(O), len(ends)]
        okO = len(O) == len(ends) and all(np.min(np.linalg.norm(O - c, axis=1)) < rr + 3 for c, rr in ends)
    except Exception: okO = False
    r["outletsOk"] = bool(okO)
    r["score"] = 1.0 if (r["coverage"] >= 0.95 and r["precision"] >= 0.95 and r["radiusErr"] is not None and r["radiusErr"] < 0.10 and okO) else 0.0
    r["coverage"], r["precision"] = round(r["coverage"], 3), round(r["precision"], 3)
    return r

# ---------- 3D duct ----------
def duct(name):
    if name == "ellipse":
        vox, ni, nj, nk = 0.3, 36, 26, 6; j, i = np.mgrid[0:nj, 0:ni]; m2 = (((i - 17.5) / 14.2) ** 2 + ((j - 12.5) / 9.3) ** 2) < 1
    else:
        vox, ni, nj, nk = 0.25, 30, 22, 8; m2 = np.zeros((nj, ni), bool); m2[4:18, 3:27] = True; m2[4:9, 3:11] = False   # L-shaped duct
    path = f"{WORK}/duct_{name}.raw"; np.broadcast_to(m2[None], (nk, nj, ni)).astype(np.uint8).tofile(path)
    G = 0.08; S = 8; fine = np.kron(m2, np.ones((S, S), bool)); h = vox / S; idx = -np.ones(fine.shape, int); idx[fine] = np.arange(fine.sum())
    rows, cols, vals = [], [], []; n = int(fine.sum()); diag = np.zeros(n)
    for dj, di in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        nb = np.roll(idx, (-dj, -di), (0, 1)); inside = np.roll(fine, (-dj, -di), (0, 1))
        if dj == 1: inside[-1, :] = False
        if dj == -1: inside[0, :] = False
        if di == 1: inside[:, -1] = False
        if di == -1: inside[:, 0] = False
        a = idx[fine & inside]; b = nb[fine & inside]; rows += a.tolist(); cols += b.tolist(); vals += [-1.0] * len(a); np.add.at(diag, a, 1.0)
        w = idx[fine & ~inside]; np.add.at(diag, w, 2.0)
    A = sp.csr_matrix((vals + diag.tolist(), (rows + list(range(n)), cols + list(range(n)))), shape=(n, n))
    u = spl.spsolve(A.tocsc(), np.full(n, G / MU * h * h)); U = np.zeros(fine.shape); U[fine] = u
    Uv = U.reshape(nj, S, ni, S).mean((1, 3)); Q = float(U.sum() * h * h)
    inp = {"mask": {"raw": path, "dtype": "uint8", "dims": [ni, nj, nk], "ijkToRAS": [[vox, 0, 0, 0], [0, vox, 0, 0], [0, 0, vox, 0], [0, 0, 0, 1]]}, "voxel": vox, "axis": "k", "bodyForce": G, "viscosity": MU, "density": RHO}
    return inp, Q, Uv, m2

def check(model):
    res = {}
    run = lambda verb, inp, tag: run_ts(T, model, verb, inp, WORK, tag)
    # 1 steady
    ok, det = [], []
    for n, (lv, seed) in enumerate([(3, 1), (7, 2)]):
        tree, rnd = random_tree(lv, seed); outs = [{"node": o, "resistance": float(2 + 20 * rnd.random()), "pressure": float(500 + 500 * rnd.random())} for o in tree["outlets"]]
        if n == 0: outs[0]["resistance"] = 0.0
        P, F = steady_ref(tree, MU, 9000.0, outs); o, note, s = run("steady", {"tree": tree, "viscosity": MU, "inflow": 9000.0, "outlets": outs}, f"steady{n}"); o = o or {}
        ep, ef = rel(o.get("pressure"), P), rel(o.get("flow"), F); ok.append(ep < 0.01 and ef < 0.01); det.append({"segments": len(tree["segments"]), "pErr": g3(ep), "qErr": g3(ef), "note": note[-200:] if not o else ""})
    res["1 steady"] = {"score": float(np.mean(ok)), "cases": det}
    # 2 pulsatile
    inp = pulsatile_input(); ts, pin, qo = pulsatile_ref(inp); o, note, s = run("pulsatile", inp, "puls"); o = o or {}
    ep = rms(o.get("inletPressure"), pin); eq = max([rms(a, b) for a, b in zip(o.get("outletFlow") or [], qo)] + ([] if len(o.get("outletFlow") or []) == len(qo) else [float("inf")]))
    res["2 pulsatile"] = {"score": 1.0 if ep < 0.02 and eq < 0.02 else 0.0, "pRms": g3(ep), "qRms": g3(eq), "refPressure_Pa": [g3(pin.min()), g3(pin.max())], "secs": round(s), "note": note[-200:] if not o else ""}
    # 3 scenarios
    o, note, s = run("scenarios", {**inp, "scenarios": SCEN}, "scen"); got = {x.get("name"): x for x in (o or {}).get("scenarios", [])}; ok, det = [], {}
    for sc in SCEN:
        ts, pin, qo = pulsatile_ref(inp, 240, sc); g = got.get(sc["name"], {})
        ref = {"meanInletPressure": pin.mean(), "systolicInletPressure": pin.max(), "diastolicInletPressure": pin.min()}
        errs = {k: (abs(float(g[k]) - v) / abs(v) if isinstance(g.get(k), (int, float)) else float("inf")) for k, v in ref.items()}
        errs["meanOutletFlow"] = rel(g.get("meanOutletFlow"), qo.mean(1)); e = max(errs.values()); ok.append(e < 0.02); det[sc["name"]] = {"maxErr": g3(e), "refMeanP": g3(pin.mean())}
    res["3 scenarios"] = {"score": float(np.mean(ok)), "cases": det, "note": note[-200:] if not o else ""}
    # 4 extraction, 6 end to end
    sc4, det4, e2e = [], {}, {"score": 0.0}
    for name in ("A", "B"):
        info = phantom(name); vol = {"raw": info["path"], "dtype": "float32", "dims": info["dims"], "ijkToRAS": info["M"].tolist()}
        ex, note, s = run("extract", {"volume": vol, "seed": info["seed"]}, f"extract{name}")
        r = score_extract(info, ex) if ex else {"score": 0.0, "note": note[-200:]}; r["secs"] = round(s); sc4.append(r["score"]); det4[name] = r
        if name == "A" and ex:
            try:
                tt = truth_tree(info); P, F = steady_ref(tt, MU, 5000.0, [{"node": o, "resistance": 0.0, "pressure": 0.0} for o in tt["outlets"]])
                def outflow(tree, flows):
                    out = {}
                    for o in tree["outlets"]: out[o] = sum((f if sg["b"] == o else -f) for sg, f in zip(tree["segments"], flows) if o in (sg["a"], sg["b"]))
                    return out
                tf = outflow(tt, F); tr, note, s = run("tree", ex, "treeA")
                st, note2, s = run("steady", {"tree": tr, "viscosity": MU, "inflow": 5000.0, "outlets": [{"node": o, "resistance": 0.0, "pressure": 0.0} for o in tr["outlets"]]}, "e2eA")
                gf = outflow(tr, st["flow"]); errs = []
                for o, f in tf.items():
                    c = np.array(tt["nodes"][o]); k = min(gf, key=lambda q: np.linalg.norm(np.array(tr["nodes"][q]) - c)); errs.append(abs(gf[k] / 5000 - f / 5000) / (f / 5000))
                e2e = {"score": 1.0 if max(errs) < 0.25 and len(gf) == len(tf) else 0.0, "fractionErr": [g3(e) for e in errs], "trueFractions": [g3(f / 5000) for f in tf.values()], "segments": len(tr["segments"])}
            except Exception as e: e2e = {"score": 0.0, "error": repr(e)[:200]}
    res["4 extraction"] = {"score": float(np.mean(sc4)), "cases": det4}
    # 5 flow3d
    ok, det = [], {}
    for name in ("ellipse", "L"):
        inp3, Q, Uv, m2 = duct(name); o, note, s = run("flow3d", inp3, f"duct{name}"); d = {"refQ": g3(Q), "secs": round(s)}
        try:
            q = float(o["flowRate"]); ni, nj, nk = inp3["mask"]["dims"]; V = np.fromfile(o["velocity"]["raw"], "<f4").reshape(nk, nj, ni)
            e = float(np.sqrt(np.mean((V[:, m2] - Uv[m2][None]) ** 2)) / Uv.max()); d.update(Q=g3(q), qErr=g3(abs(q - Q) / Q), fieldRms=g3(e), maxV=g3(float(o.get("maxVelocity", 0))), refMaxV=g3(float(Uv.max())))
            ok.append(abs(q - Q) / Q < 0.05 and e < 0.05)
        except Exception as e: ok.append(False); d["error"] = repr(e)[:150]; d["note"] = note[-200:]
        det[name] = d
    res["5 flow3d"] = {"score": float(np.mean(ok)), "cases": det}
    res["6 end to end"] = e2e
    s7 = scene(T, model); res["7 scene"] = {"score": 1.0 if s7.get("pass") else 0.0, **{k: v for k, v in s7.items() if k != "pass"}}
    import subprocess; d = rundir(T, model)
    res["uses"] = {"tsFilesWithComputePipeline": subprocess.run(f"grep -l createComputePipeline {d}/*.ts 2>/dev/null | wc -l", shell=True, capture_output=True, text=True).stdout.strip()}
    return res

if __name__ == "__main__":
    for model in sys.argv[1:]:
        r = check(model); json.dump(r, open(f"{WORK}/result.{model}.json", "w"), indent=1)
        print(model); print(json.dumps(r, indent=1))
