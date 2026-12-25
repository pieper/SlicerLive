# Test-case generator for the network solvers (run dir only). Builds random binary trees and
# reference periodic solutions with scipy ODE integration (independent of the TS code).
import json, math, sys
import numpy as np
from scipy.integrate import solve_ivp

MU = 0.0035

def make_tree(seed, depth=5, root_r=6.0, root_L=40.0):
    rng = np.random.default_rng(seed)
    nodes = [[0.0, 0.0, 0.0]]
    segs = []
    outlets = []
    def grow(node, r, L, d, direction):
        if d == 0:
            outlets.append(node)
            return
        for _ in range(2):
            ang = rng.uniform(0.3, 0.8)
            v = direction + ang * rng.normal(size=3)
            v = v / np.linalg.norm(v)
            child_len = L * rng.uniform(0.7, 1.0)
            p = np.array(nodes[node]) + v * child_len
            nodes.append(p.tolist())
            c = len(nodes) - 1
            cr = r * rng.uniform(0.75, 0.85)
            segs.append({"a": node, "b": c, "radius": cr, "length": child_len})
            grow(c, cr, child_len * 0.9, d - 1, v)
    grow(0, root_r, root_L, depth, np.array([0.0, 0.0, 1.0]))
    # root stem
    nodes.append([0.0, 0.0, -root_L])
    segs.insert(0, {"a": len(nodes) - 1, "b": 0, "radius": root_r * 1.2, "length": root_L})
    # shift node indices: stem node is index len-1, make it the inlet
    inlet = len(nodes) - 1
    # rebuild indices so stem node (inlet) connects to node 0 (segs[0] already a=1?)
    return {"nodes": nodes, "segments": segs, "inlet": inlet, "outlets": outlets}

def reference(tree, mu, T, inflow_fn, outs, nOut=64, periods=40):
    N = len(tree["nodes"]); nodes = tree["nodes"]
    segs = tree["segments"]
    K = len(outs)
    G0 = np.zeros((N, N))
    for s in segs:
        R = 8 * mu * s["length"] / (math.pi * s["radius"] ** 4)
        g = 1 / R
        a, b = s["a"], s["b"]
        G0[a, a] += g; G0[b, b] += g; G0[a, b] -= g; G0[b, a] -= g
    gp = np.array([1 / o["Rp"] for o in outs])
    for k, o in enumerate(outs):
        G0[o["node"], o["node"]] += gp[k]
    inl = tree["inlet"]
    Gi = np.linalg.inv(G0)
    C = np.array([o["C"] for o in outs]); Rd = np.array([o["Rd"] for o in outs]); Pd = np.array([o["pressure"] for o in outs])
    on = [o["node"] for o in outs]
    def rhs(t, Pc):
        Q = inflow_fn(t % T)
        b = np.zeros(N); b[inl] = Q
        b[on] += gp * Pc
        P = Gi @ b
        Pn = P[on]
        Qo = gp * (Pn - Pc)
        return (Qo - (Pc - Pd) / Rd) / C
    sol = solve_ivp(rhs, (0, periods * T), np.zeros(K), method="DOP853", rtol=1e-11, atol=1e-12, dense_output=True)
    ts = np.linspace(0, T, nOut, endpoint=False) + (periods - 1) * T
    out_in = []; out_q = [[] for _ in range(K)]
    for t in ts:
        Pc = sol.sol(t)
        b = np.zeros(N); b[inl] = inflow_fn(t % T); b[on] += gp * Pc
        P = Gi @ b
        out_in.append(P[inl])
        for k in range(K):
            out_q[k].append(gp[k] * (P[on[k]] - Pc[k]))
    # periodicity check: state at start vs end of last period
    return np.array(out_in), np.array(out_q), sol.y[:, -1] - sol.sol((periods - 1) * T)

if __name__ == "__main__":
    seed = int(sys.argv[1]) if len(sys.argv) > 1 else 1
    tree = make_tree(seed, depth=int(sys.argv[2]) if len(sys.argv) > 2 else 3)
    T = 0.8
    # half-sine systolic pulse, zero in diastole, mean ~ 80 mm^3/s per outlet scale
    Nin = 64
    qs = []
    for k in range(Nin):
        t = k * T / Nin
        qs.append(max(0.0, math.sin(math.pi * t / (0.35 * T))) * 2.0e4 if t < 0.35 * T else 0.0)
    qs = np.array(qs)
    def inflow_fn(t):
        pos = t / T * Nin
        i0 = int(math.floor(pos)) % Nin; f = pos - math.floor(pos)
        return qs[i0] * (1 - f) + qs[(i0 + 1) % Nin] * f
    outs = []
    rng = np.random.default_rng(seed + 100)
    for n in tree["outlets"]:
        outs.append({"node": n, "Rp": float(rng.uniform(0.5, 2.0)), "C": float(rng.uniform(0.5, 3.0)),
                     "Rd": float(rng.uniform(0.2, 0.8)), "pressure": 0.0})
    nOut = 40
    ref_in, ref_q, resid = reference(tree, MU, T, inflow_fn, outs, nOut=nOut)
    inp = {"tree": tree, "viscosity": MU, "period": T, "inflow": qs.tolist(), "outlets": outs, "samples": nOut}
    json.dump(inp, open(sys.argv[3] if len(sys.argv) > 3 else "pulse_in.json", "w"))
    json.dump({"inletPressure": ref_in.tolist(), "outletFlow": ref_q.tolist(), "residual": resid.tolist()},
              open((sys.argv[3] if len(sys.argv) > 3 else "pulse_in.json").replace("_in", "_ref"), "w"))
    print("segments", len(tree["segments"]), "outlets", len(outs), "residual", np.abs(resid).max())
