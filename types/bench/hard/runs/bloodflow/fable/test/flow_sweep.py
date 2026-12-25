import json, sys, subprocess, os, numpy as np
here = os.path.dirname(os.path.abspath(__file__)); run = os.path.join(here, '..', 'run.ts'); tmp = os.path.join(here, 'tmp', 'sw' + str(os.getpid())); os.makedirs(tmp, exist_ok=True)
env = dict(os.environ); env.update(dict(a.split('=') for a in sys.argv[1:]))
mu, G = 0.0035, 0.02
rng = np.random.default_rng(5)
res = {}
for kind, Rs in (('small', np.linspace(4.5, 8, 12)), ('mid', np.linspace(8, 14, 12)), ('int', [6, 8, 10, 12, 16, 20]), ('ell', np.linspace(6, 12, 8))):
    for R in Rs:
        n = int(2 * R * (1.7 if kind == 'ell' else 1) + 6); c = (n / 2 + rng.random(), n / 2 + rng.random()) if kind != 'int' else (n // 2, n // 2)
        i, j = np.meshgrid(np.arange(n), np.arange(n), indexing='ij'); x = i - c[0]; y = j - c[1]
        if kind == 'ell':
            a, b = R * 1.6, R * 0.8; th = rng.random() * 3; xr = x * np.cos(th) + y * np.sin(th); yr = -x * np.sin(th) + y * np.cos(th)
            e = (xr / a) ** 2 + (yr / b) ** 2; inside = e < 1; u = G / (2 * mu) * a * a * b * b / (a * a + b * b) * (1 - e); Q = np.pi * G * a ** 3 * b ** 3 / (4 * mu * (a * a + b * b))
        else:
            inside = x * x + y * y < R * R; u = G / (4 * mu) * (R * R - x * x - y * y); Q = np.pi * G * R ** 4 / (8 * mu)
        u = np.where(inside, u, 0); nk = 4
        m = np.repeat(inside[:, :, None], nk, axis=2).astype(np.uint8)
        raw = os.path.join(tmp, 'mask.raw'); m.transpose(2, 1, 0).tofile(raw)
        inp = dict(mask=dict(raw=raw, dtype='uint8', dims=[n, n, nk]), voxel=1, axis='k', bodyForce=G, viscosity=mu, density=0.00106)
        a_, b_ = os.path.join(tmp, 'f_in.json'), os.path.join(tmp, 'f_out.json'); json.dump(inp, open(a_, 'w'))
        subprocess.run(['deno', 'run', '-A', '--unstable-webgpu', run, 'flow3d', a_, b_], check=True, stdout=subprocess.DEVNULL, env=env)
        out = json.load(open(b_))
        v = np.fromfile(out['velocity']['raw'], dtype=np.float32).reshape(nk, n, n).transpose(2, 1, 0)
        res.setdefault(kind, []).append((out['flowRate'] / Q - 1, np.sqrt(np.mean((v - u[:, :, None]) ** 2)) / u.max()))
for k, v in res.items():
    v = np.array(v); print(f'{k:6s} Q err mean {v[:,0].mean():+.4f} std {v[:,0].std():.4f} worst {np.abs(v[:,0]).max():.4f} | field rms mean {v[:,1].mean():.4f} worst {v[:,1].max():.4f}')
