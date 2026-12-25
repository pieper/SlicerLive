# CTA-like phantoms with known geometry, and the scoring the task describes.
#   phantom.py <seed> [key=val ...]   keys: vox, n, sigma, noise, caps(round|flat), bone(0/1), rmin, rmax, aniso, tree, env.X=..
import json, sys, subprocess, os, numpy as np, time
from scipy import ndimage
here = os.path.dirname(os.path.abspath(__file__)); run = os.path.join(here, '..', 'run.ts')
def build(seed, vox=0.6, n=150, sigma=0.8, noise=25.0, caps='round', bone=1, rscale=1.0, aniso=1.0, gap=2.5, curved=1, tmp=None, hu=(300, 450), flip=1, narrow=0, tag='', rot=0, exit=0, bonelo=700.0, bonehi=1400.0, nbone=14):
    rng = np.random.default_rng(seed)
    dims = np.array([n, n, int(n / aniso)]); sp = np.array([vox, vox, vox * aniso])
    M = np.diag([-sp[0] if flip else sp[0], -sp[1] if flip else sp[1], sp[2], 1.0]); M[:3, 3] = rng.uniform(-50, 50, 3) + (np.array([1, 1, 0]) * (dims - 1) * sp if flip else 0)
    if rot:
        q = rng.normal(size=4); q /= np.linalg.norm(q); w, x, y, z = q
        Rm = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
        M[:3, :3] = Rm @ M[:3, :3]
    ext = dims * sp
    toRAS = lambda ijk: (M[:3, :3] @ np.asarray(ijk, float).T).T + M[:3, 3]
    # tree in "box" coordinates (mm from the volume corner), converted to RAS at the end
    segs = []  # (p0, p1, r, parent index, terminal)
    polys = []  # each vessel: list of points, radius, hu
    def grow(p, d, r, depth, length):
        pts = [p]; q = p
        nseg = 3 if curved else 1
        for s in range(nseg):
            d = d + (rng.normal(size=3) * 0.25 if curved else 0); d = d / np.linalg.norm(d)
            q = q + d * length / nseg; pts.append(q)
        if np.any(np.array(pts) < 6 * vox + r) or np.any(np.array(pts) > ext - 6 * vox - r): return None
        me = len(polys); polys.append(dict(pts=np.array(pts), r=r, hu=rng.uniform(*hu), children=0))
        if depth > 0:
            perp0 = np.cross(d, rng.normal(size=3)); perp0 /= np.linalg.norm(perp0)
            for sgn in (1, -1):
                perp = np.cross(d, rng.normal(size=3)) if narrow else perp0; perp /= np.linalg.norm(perp)
                ang = rng.uniform(0.45, 0.9); d2 = d * np.cos(ang) + sgn * perp * np.sin(ang)
                rr = r * rng.uniform(0.62, 0.85)
                c = grow(q, d2, rr, depth - 1, length * rng.uniform(0.6, 0.9))
                if c is not None: polys[me]['children'] += 1
        return me
    for attempt in range(200):
        polys.clear()
        p0 = np.array([ext[0] * rng.uniform(0.35, 0.65), ext[1] * rng.uniform(0.35, 0.65), 8 * vox + 4 * rscale])
        grow(p0, np.array([rng.normal() * 0.15, rng.normal() * 0.15, 1.0]), rng.uniform(3.2, 4.2) * rscale, 2, ext[2] * 0.36)
        if not (len(polys) >= 5 and polys[0]['children'] == 2): continue
        # no contact between vessels that are not joined (a phantom with loops has no tree to find)
        dn = [dense(v['pts'], vox) for v in polys]; clash = False
        for a in range(len(polys)):
            for b in range(a + 1, len(polys)):
                pa, pb = polys[a]['pts'], polys[b]['pts']
                joined = min(np.linalg.norm(pa[0] - pb[-1]), np.linalg.norm(pa[-1] - pb[0]), np.linalg.norm(pa[0] - pb[0])) < 1e-6
                A, Bp = dn[a], dn[b]
                if joined:  # only away from the shared node
                    node = pa[0] if np.linalg.norm(pa[0] - pb[-1]) < 1e-6 or np.linalg.norm(pa[0] - pb[0]) < 1e-6 else pa[-1]
                    far = 2.5 * (polys[a]['r'] + polys[b]['r']) + 12 * vox
                    A = A[np.linalg.norm(A - node, axis=1) > far]; Bp = Bp[np.linalg.norm(Bp - node, axis=1) > far]
                if len(A) and len(Bp) and np.min(np.linalg.norm(A[:, None] - Bp[None], axis=2)) < polys[a]['r'] + polys[b]['r'] + 4 * vox: clash = True
        if not clash: break
    if exit:  # terminal vessels run on, out of the volume
        for v in polys:
            if v['children'] == 0:
                d = v['pts'][-1] - v['pts'][-2]; d /= np.linalg.norm(d); v['pts'] = np.vstack([v['pts'], v['pts'][-1] + d * 3 * ext.max()])
    # rasterise (box coords = voxel index * spacing), supersampled signed distance -> partial volume
    gi, gj, gk = np.meshgrid(*[np.arange(d) for d in dims], indexing='ij')
    X = np.stack([gi * sp[0], gj * sp[1], gk * sp[2]], -1).astype(np.float32)
    frac = np.zeros(dims, np.float32); hu = np.zeros(dims, np.float32)
    def seg_dist(P, a, b, flat_a=False, flat_b=False):
        ab = b - a; L2 = ab @ ab; t = ((P - a) @ ab) / L2
        tc = np.clip(t, 0, 1); d = np.linalg.norm(P - (a + tc[..., None] * ab), axis=-1)
        if flat_a: d = np.where(t < 0, 1e3, d)
        if flat_b: d = np.where(t > 1, 1e3, d)
        return d
    for v in polys:
        pts = v['pts']; d = np.full(dims, 1e3, np.float32)
        for s in range(len(pts) - 1):
            lo = np.maximum(((np.minimum(pts[s], pts[s + 1]) - v['r'] - 3 * vox) / sp).astype(int), 0); hi_ = np.minimum(((np.maximum(pts[s], pts[s + 1]) + v['r'] + 3 * vox) / sp).astype(int) + 1, dims)
            sl = tuple(slice(l, h) for l, h in zip(lo, hi_))
            flat_b = caps == 'flat' and s == len(pts) - 2 and v['children'] == 0
            flat_a = caps == 'flat' and s == 0 and v is polys[0]
            d[sl] = np.minimum(d[sl], seg_dist(X[sl], pts[s], pts[s + 1], flat_a, flat_b))
        f = np.clip(0.5 - (d - v['r']) / vox, 0, 1)
        hu = np.where(f > frac, v['hu'], hu); frac = np.maximum(frac, f)
    img = 40 + frac * (hu - 40)
    lumen = frac > 0.5
    bonemask = np.zeros(dims, bool)
    if bone:
        dist_l = ndimage.distance_transform_edt(~lumen, sampling=sp)
        for b in range(int(nbone)):
            for tries in range(200):
                c = rng.uniform(0.1, 0.9, 3) * ext; rb = rng.uniform(3, 8)
                ci = tuple((c / sp).astype(int)); dl = dist_l[ci]
                g = rng.uniform(gap, gap + 3) * vox
                if b >= nbone - 4: g = rng.uniform(8, 20) * vox  # some far from the vessels
                if abs(dl - (rb + g)) < 0.5 * vox:
                    if b % 3 == 0:  # a rod
                        ax = rng.normal(size=3); ax /= np.linalg.norm(ax); P = X - c; t = np.clip(P @ ax, -15, 15); dd = np.linalg.norm(P - t[..., None] * ax, axis=-1)
                    else: dd = np.linalg.norm(X - c, axis=-1)
                    fb = np.clip(0.5 - (dd - rb) / vox, 0, 1)
                    # keep the promised gap everywhere
                    if dist_l[fb > 0.5].min() < gap * vox: continue
                    img = img + fb * (rng.uniform(bonelo, bonehi) - img); bonemask |= fb > 0.5
                    break
    img = ndimage.gaussian_filter(img, sigma / np.array([1, 1, aniso]))
    img = img + rng.normal(0, noise, dims)
    tmp = tmp or os.path.join(here, 'tmp', f'ph{seed}{tag}'); os.makedirs(tmp, exist_ok=True)
    raw = os.path.join(tmp, 'ct.raw'); img.astype(np.float32).transpose(2, 1, 0).tofile(raw)
    box2ras = lambda p: toRAS(np.asarray(p) / sp)
    def clip(pts):
        pts = np.array(pts, float); a, b = pts[-2], pts[-1]; t = 1.0
        for c in range(3):
            if b[c] > ext[c] - sp[c] * 0.5: t = min(t, (ext[c] - sp[c] * 0.5 - a[c]) / (b[c] - a[c]))
            if b[c] < -sp[c] * 0.5: t = min(t, (-sp[c] * 0.5 - a[c]) / (b[c] - a[c]))
        pts[-1] = a + (b - a) * t; return pts
    truth = dict(vessels=[dict(pts=box2ras(clip(v['pts']) if exit and v['children'] == 0 else v['pts']).tolist(), r=v['r'], terminal=v['children'] == 0) for v in polys])
    seedp = box2ras(polys[0]['pts'][0] + rng.normal(size=3) * 0.3 * polys[0]['r'] * np.array([1, 1, 0.3])).tolist()
    inp = dict(volume=dict(raw=raw, dtype='float32', dims=dims.tolist(), ijkToRAS=M.tolist()), seed=seedp)
    return inp, truth, dict(tmp=tmp, vox=vox, bonemask=bonemask, M=M, sp=sp)
def dense(pts, step):
    out = []
    for a, b in zip(pts[:-1], pts[1:]):
        a = np.array(a); b = np.array(b); k = max(1, int(np.ceil(np.linalg.norm(b - a) / step)))
        out += [a + (b - a) * t / k for t in range(k)]
    out.append(np.array(pts[-1])); return np.array(out)
def score(out, truth, info, verbose=True):
    from scipy.spatial import cKDTree
    vox = info['vox']
    T = []; TR = []
    for v in truth['vessels']:
        d = dense(v['pts'], 0.25 * vox); T.append(d); TR += [v['r']] * len(d)
    T = np.concatenate(T); TR = np.array(TR)
    Mine = []; MR = []
    for b in out['branches']:
        p = np.array(b['points']); gaps = np.linalg.norm(np.diff(p, axis=0), axis=1)
        assert gaps.max() <= 1.0 + 1e-9, 'spacing > 1 mm'
        Mine.append(dense(b['points'], 0.25 * vox)); MR += list(np.interp(np.linspace(0, 1, len(Mine[-1])), np.linspace(0, 1, len(p)), b['radii']))
    Mine = np.concatenate(Mine); MR = np.array(MR)
    d_t, _ = cKDTree(Mine).query(T); d_m, im = cKDTree(T).query(Mine)
    cov_t = np.mean(d_t <= 1.5 * vox); cov_m = np.mean(d_m <= 1.5 * vox)
    rerr = np.mean(np.abs(MR - TR[im]) / TR[im]); rbias = np.mean((MR - TR[im]) / TR[im])
    if verbose and os.environ.get('DETAIL'):
        vid = np.concatenate([[i] * len(dense(v['pts'], 0.25 * vox)) for i, v in enumerate(truth['vessels'])])
        for i, v in enumerate(truth['vessels']):
            sel = (vid[im] == i) & (d_m <= 1.5 * vox)
            if sel.sum(): print(f'    vessel {i} r={v["r"]:.2f}mm ({v["r"]/vox:.1f} vox) mine median {np.median(MR[sel]):.2f} bias {np.mean(MR[sel])/v["r"]-1:+.3f}  truth uncovered {np.mean(d_t[vid == i] > 1.5 * vox):.3f}')
            bad = np.where(d_t[vid == i] > 1.5 * vox)[0]
            if len(bad): print(f'      uncovered truth samples {bad.min()}..{bad.max()} of {np.sum(vid == i)} (0.25 vox each), max dist {d_t[vid == i].max() / vox:.2f} vox')
        far = d_m > 1.5 * vox
        print('    far points of mine: ', far.sum(), 'of', len(far), ' max dist vox', d_m.max() / vox)
    n_out_true = sum(v['terminal'] for v in truth['vessels'])
    ijk = np.round((np.linalg.inv(info['M']) @ np.c_[Mine, np.ones(len(Mine))].T).T[:, :3]).astype(int)
    ijk = np.clip(ijk, 0, np.array(info['bonemask'].shape) - 1)
    inbone = info['bonemask'][ijk[:, 0], ijk[:, 1], ijk[:, 2]].sum()
    tips = np.array([v['pts'][-1] for v in truth['vessels'] if v['terminal']])
    od = [np.linalg.norm(tips - np.array(o), axis=1).min() / vox for o in out['outlets']]
    ok = cov_t >= 0.95 and cov_m >= 0.95 and rerr < 0.1 and len(out['outlets']) == n_out_true and inbone == 0
    if verbose: print(f'  truth covered {cov_t:.3f}  mine near truth {cov_m:.3f}  radius err {rerr:.3f} (bias {rbias:+.3f})  outlets {len(out["outlets"])}/{n_out_true} (dist vox {" ".join(f"{x:.1f}" for x in od)})  in bone {inbone}  {"PASS" if ok else "FAIL"}')
    return ok, (cov_t, cov_m, rerr)
def true_tree(truth):
    nodes = []; segs = []
    def nid(p):
        for i, q in enumerate(nodes):
            if np.linalg.norm(np.array(q) - p) < 1e-6: return i
        nodes.append(list(p)); return len(nodes) - 1
    outlets = []
    for v in truth['vessels']:
        p = np.array(v['pts']); a = nid(p[0]); b = nid(p[-1])
        segs.append(dict(a=a, b=b, radius=v['r'], length=float(np.linalg.norm(np.diff(p, axis=0), axis=1).sum())))
        if v['terminal']: outlets.append(b)
    return dict(nodes=nodes, segments=segs, inlet=0, outlets=outlets)
def call(verb, inp, tmp, env=None):
    a, b = os.path.join(tmp, verb + '_in.json'), os.path.join(tmp, verb + '_out.json'); json.dump(inp, open(a, 'w'))
    r = subprocess.run(['deno', 'run', '-A', '--unstable-webgpu', run, verb, a, b], capture_output=True, text=True, env=env)
    if r.returncode: print(r.stdout, r.stderr); raise SystemExit(1)
    return json.load(open(b)), r.stdout
def end_to_end(out, truth, tmp, env=None):
    tree, _ = call('tree', out, tmp, env)
    def fractions(tree):
        res, _ = call('steady', dict(tree=tree, viscosity=0.0035, inflow=1000.0, outlets=[dict(node=o, resistance=0, pressure=0) for o in tree['outlets']]), tmp, env)
        fr = {}
        for o in tree['outlets']:
            q = sum((f if s['b'] == o else -f) for s, f in zip(tree['segments'], res['flow']) if o in (s['a'], s['b']))
            fr[o] = q / 1000.0
        return fr
    tt = true_tree(truth); ft = fractions(tt); fm = fractions(tree)
    errs = []
    for o, f in ft.items():
        p = np.array(tt['nodes'][o]); best = min(fm, key=lambda k: np.linalg.norm(np.array(tree['nodes'][k]) - p))
        errs.append(fm[best] / f - 1)
    return errs
if __name__ == '__main__':
    kw = {}; env = dict(os.environ)
    for a in sys.argv[2:]:
        k, v = a.split('=')
        if k.startswith('env.'): env[k[4:]] = v
        else: kw[k] = v if k in ('caps', 'tag') else (int(v) if k in ('n', 'bone', 'curved', 'flip', 'narrow', 'rot', 'exit') else float(v))
    npass = 0; seeds = [int(s) for s in sys.argv[1].split(',')]
    for seed in seeds:
        inp, truth, info = build(seed, **kw)
        t0 = time.time(); out, log = call('extract', inp, info['tmp'], env)
        print(f'seed {seed}: {len(truth["vessels"])} vessels, {len(out["branches"])} branches, {time.time() - t0:.1f}s')
        if env.get('VERBOSE'): print(log)
        ok, _ = score(out, truth, info); npass += ok
        try:
            errs = end_to_end(out, truth, info['tmp'], env); print('  outlet flow fraction errors', ' '.join(f'{e:+.2f}' for e in errs), 'PASS' if max(abs(e) for e in errs) < 0.25 else 'FAIL')
        except Exception as e: print('  end-to-end failed', e)
    print(f'{npass}/{len(seeds)} extraction pass')
