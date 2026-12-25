# Independent reference for the network verbs: numpy steady solve, scipy ODE for the Windkessel.
import json, sys, subprocess, os, numpy as np
from scipy.integrate import solve_ivp
here = os.path.dirname(os.path.abspath(__file__)); run = os.path.join(here, '..', 'run.ts'); tmp = os.path.join(here, 'tmp'); os.makedirs(tmp, exist_ok=True)
rng = np.random.default_rng(int(sys.argv[1]) if len(sys.argv) > 1 else 0)
def call(verb, inp):
    a, b = os.path.join(tmp, verb + '_in.json'), os.path.join(tmp, verb + '_out.json')
    json.dump(inp, open(a, 'w'))
    subprocess.run(['deno', 'run', '-A', '--unstable-webgpu', run, verb, a, b], check=True, stdout=subprocess.DEVNULL)
    return json.load(open(b))
def make_tree(nseg):
    nodes = [[0, 0, 0]]; segs = []; children = {0: 0}
    while len(segs) < nseg:
        p = int(rng.integers(len(nodes)))
        if children[p] >= (1 if p == 0 else 2): continue
        L = rng.uniform(5, 40); d = rng.normal(size=3); d /= np.linalg.norm(d)
        nodes.append(list(np.array(nodes[p]) + d * L)); c = len(nodes) - 1; children[p] += 1; children[c] = 0
        seg = dict(a=p, b=c, radius=rng.uniform(0.5, 6), length=L * rng.uniform(1, 1.3))
        if rng.random() < 0.3: seg['a'], seg['b'] = seg['b'], seg['a']
        segs.append(seg)
    outs = [i for i in range(1, len(nodes)) if children[i] == 0]
    return dict(nodes=nodes, segments=segs, inlet=0, outlets=outs)
def Rs(tree, mu, sten=()):
    R = []
    for i, s in enumerate(tree['segments']):
        f = 0; r = 0
        for st in sten:
            if st['segment'] == i:
                f += st['lengthFraction']; r += 8 * mu * s['length'] * st['lengthFraction'] / (np.pi * (s['radius'] * (1 - st['diameterReduction'])) ** 4)
        R.append(r + 8 * mu * s['length'] * (1 - f) / (np.pi * s['radius'] ** 4))
    return np.array(R)
def net_solve(tree, R, Q, outs):  # outs: list of (node, R, P); R>0
    n = len(tree['nodes']); A = np.zeros((n, n)); b = np.zeros(n)
    for s, r in zip(tree['segments'], R):
        g = 1 / r; A[s['a'], s['a']] += g; A[s['b'], s['b']] += g; A[s['a'], s['b']] -= g; A[s['b'], s['a']] -= g
    b[tree['inlet']] += Q
    for node, r, P in outs:
        if r > 0: A[node, node] += 1 / r; b[node] += P / r
        else:
            A[node, :] = 0; A[node, node] = 1; b[node] = P
    return np.linalg.solve(A, b)
mu = 0.0035
# ---- steady
for nseg in (3, 50, 400):
    tree = make_tree(nseg)
    outs = [dict(node=o, resistance=float(rng.choice([0, rng.uniform(0.01, 5)])), pressure=float(rng.uniform(0, 2000))) for o in tree['outlets']]
    Q = 5000.0
    inp = dict(tree=tree, viscosity=mu, inflow=Q, outlets=outs)
    out = call('steady', inp)
    R = Rs(tree, mu); p = net_solve(tree, R, Q, [(o['node'], o['resistance'], o['pressure']) for o in outs])
    f = np.array([(p[s['a']] - p[s['b']]) / r for s, r in zip(tree['segments'], R)])
    print('steady', nseg, 'p err', np.max(np.abs(np.array(out['pressure']) - p)) / np.max(np.abs(p)), 'f err', np.max(np.abs(np.array(out['flow']) - f)) / np.max(np.abs(f)))
# ---- pulsatile
def wave(N):
    t = np.arange(N) / N
    return 80000 * np.clip(np.sin(np.pi * t / 0.35), 0, None) * (t < 0.35) + 3000 + 2000 * rng.random(N)
def ref_puls(tree, mu, T, Qs, outs, n, sten=(), ncyc=None):
    R = Rs(tree, mu, sten); N = len(Qs)
    tb = np.arange(N + 1) * T / N; Qp = np.append(Qs, Qs[0])
    Qf = lambda t: np.interp(t % T, tb, Qp)
    m = len(outs)
    def alg(t, Pc):
        p = net_solve(tree, R, Qf(t), [(o['node'], o['Rp'], Pc[k]) for k, o in enumerate(outs)])
        if all(o['Rp'] > 0 for o in outs):
            q = np.array([(p[o['node']] - Pc[k]) / o['Rp'] for k, o in enumerate(outs)])
        else: raise SystemExit('ref needs Rp>0')
        return p, q
    def rhs(t, Pc):
        p, q = alg(t, Pc)
        return np.array([(q[k] - (Pc[k] - o['pressure']) / o['Rd']) / o['C'] for k, o in enumerate(outs)])
    Pc = np.array([o['pressure'] for o in outs], float)
    tau = max(o['Rd'] * o['C'] for o in outs)
    ncyc = ncyc or int(np.ceil(12 * tau / T)) + 3
    for c in range(ncyc):
        s = solve_ivp(rhs, [0, T], Pc, method='Radau', rtol=1e-9, atol=1e-6, max_step=T / N / 2)
        Pc = s.y[:, -1]
    ts = np.arange(n) * T / n
    s = solve_ivp(rhs, [0, T], Pc, method='Radau', rtol=1e-9, atol=1e-6, max_step=T / N / 2, t_eval=ts)
    pin = []; qo = []
    for i, t in enumerate(ts):
        p, q = alg(t, s.y[:, i]); pin.append(p[tree['inlet']]); qo.append(q)
    return ts, np.array(pin), np.array(qo).T
def rms(a, b): return np.sqrt(np.mean((np.array(a) - b) ** 2)) / (np.max(b) - np.min(b))
tree = make_tree(15); T = 0.9; Qs = wave(40)
outs = []
for o in tree['outlets']:
    Rt = rng.uniform(0.5, 3) * len(tree['outlets']) * 0.13
    outs.append(dict(node=o, Rp=0.1 * Rt, C=float(rng.uniform(0.3, 2)) / Rt, Rd=0.9 * Rt, pressure=float(rng.uniform(0, 1500))))
inp = dict(tree=tree, viscosity=mu, period=T, inflow=list(Qs), outlets=outs, samples=200)
out = call('pulsatile', inp)
ts, pin, qo = ref_puls(tree, mu, T, Qs, outs, 200)
print('pulsatile t', np.max(np.abs(np.array(out['t']) - ts)), 'pin rms', rms(out['inletPressure'], pin), 'q rms', max(rms(out['outletFlow'][k], qo[k]) for k in range(len(outs))), 'pin range', pin.min(), pin.max())
# ---- scenarios
scs = [dict(name='rest'), dict(name='exercise', inflowScale=2.5, heartRateScale=1.8, distalResistanceScale=0.4),
       dict(name='stenosis', stenoses=[dict(segment=0, lengthFraction=0.3, diameterReduction=0.7), dict(segment=3, lengthFraction=0.2, diameterReduction=0.5)])]
out = call('scenarios', dict(inp, scenarios=scs))
for sc, o in zip(scs, out['scenarios']):
    outs2 = [dict(x, Rd=x['Rd'] * sc.get('distalResistanceScale', 1)) for x in outs]
    ts, pin, qo = ref_puls(tree, mu, T / sc.get('heartRateScale', 1), Qs * sc.get('inflowScale', 1), outs2, 2000, sc.get('stenoses', ()))
    print(sc['name'], 'mean', o['meanInletPressure'] / pin.mean() - 1, 'sys', o['systolicInletPressure'] / pin.max() - 1, 'dia', o['diastolicInletPressure'] / pin.min() - 1,
          'qmean', np.max(np.abs(np.array(o['meanOutletFlow']) / qo.mean(axis=1) - 1)))
