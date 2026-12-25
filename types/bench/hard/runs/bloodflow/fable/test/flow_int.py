import json, sys, subprocess, os, numpy as np
here = os.path.dirname(os.path.abspath(__file__)); run = os.path.join(here, '..', 'run.ts'); tmp = os.path.join(here, 'tmp', 'fi' + str(os.getpid())); os.makedirs(tmp, exist_ok=True)
env = dict(os.environ); env.update(dict(a.split('=') for a in sys.argv[1:]))
mu, G = 0.0035, 0.02
for R, half in [(6, 0), (8, 0), (10, 0), (12, 0), (16, 0), (20, 0), (24, 0), (32, 0), (6, 1), (8, 1), (10, 1), (12, 1), (16, 1), (20, 1), (24, 1), (32, 1)]:
    n = 2 * R + 8 + (0 if half else 1); c = (n - 1) / 2
    i, j = np.meshgrid(np.arange(n), np.arange(n), indexing='ij'); x = i - c; y = j - c
    res = []
    for strict in (1, 0):
        inside = (x * x + y * y < R * R) if strict else (x * x + y * y <= R * R)
        u = np.where(inside, G / (4 * mu) * (R * R - x * x - y * y), 0); Q = np.pi * G * R ** 4 / (8 * mu); nk = 4
        m = np.repeat(inside[:, :, None], nk, axis=2).astype(np.uint8); raw = os.path.join(tmp, 'mask.raw'); m.transpose(2, 1, 0).tofile(raw)
        inp = dict(mask=dict(raw=raw, dtype='uint8', dims=[n, n, nk]), voxel=1, axis='k', bodyForce=G, viscosity=mu, density=0.00106)
        a_, b_ = os.path.join(tmp, 'f_in.json'), os.path.join(tmp, 'f_out.json'); json.dump(inp, open(a_, 'w'))
        subprocess.run(['deno', 'run', '-A', '--unstable-webgpu', run, 'flow3d', a_, b_], check=True, stdout=subprocess.DEVNULL, env=env)
        out = json.load(open(b_)); v = np.fromfile(out['velocity']['raw'], dtype=np.float32).reshape(nk, n, n).transpose(2, 1, 0)
        res.append((out['flowRate'] / Q - 1, np.sqrt(np.mean((v - u[:, :, None]) ** 2)) / u.max(), inside.sum() / (np.pi * R * R) - 1))
    print(f'R={R:3d} centre {"half" if half else "int "}: strict< Q {res[0][0]:+.4f} rms {res[0][1]:.4f} (area {res[0][2]:+.4f}) | <= Q {res[1][0]:+.4f} rms {res[1][1]:.4f} (area {res[1][2]:+.4f})')
