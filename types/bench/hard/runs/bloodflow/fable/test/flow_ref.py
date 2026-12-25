# Analytic duct-flow cases for flow3d: circle, ellipse, rectangle.  usage: flow_ref.py [env KEY=VAL ...]
import json, sys, subprocess, os, numpy as np
here = os.path.dirname(os.path.abspath(__file__)); run = os.path.join(here, '..', 'run.ts'); tmp = os.path.join(here, 'tmp'); os.makedirs(tmp, exist_ok=True)
env = dict(os.environ); env.update(dict(a.split('=') for a in sys.argv[1:]))
mu, G, rho = 0.0035, 0.02, 0.00106
def rect(x, y, a, b):
    u = np.zeros_like(x); Q = 0
    for n in range(1, 200, 2):
        u += (-1) ** ((n - 1) // 2) * (1 - np.cosh(np.clip(n * np.pi * y / (2 * a), -700, 700)) / np.cosh(min(n * np.pi * b / (2 * a), 700))) * np.cos(n * np.pi * x / (2 * a)) / n ** 3
        Q += np.tanh(n * np.pi * b / (2 * a)) / n ** 5
    return 16 * a * a * G / (mu * np.pi ** 3) * u, 4 * b * a ** 3 * G / (3 * mu) * (1 - 192 * a / (np.pi ** 5 * b) * Q)
def case(name, shape, dx, ni, nj, nk, c):
    i, j = np.meshgrid(np.arange(ni), np.arange(nj), indexing='ij')
    x = (i - c[0]) * dx; y = (j - c[1]) * dx
    if shape[0] == 'circle':
        R = shape[1]; inside = x * x + y * y < R * R; u = G / (4 * mu) * (R * R - x * x - y * y); Q = np.pi * G * R ** 4 / (8 * mu)
    elif shape[0] == 'ellipse':
        a, b = shape[1:]; inside = (x / a) ** 2 + (y / b) ** 2 < 1; u = G / (2 * mu) * a * a * b * b / (a * a + b * b) * (1 - (x / a) ** 2 - (y / b) ** 2); Q = np.pi * G * a ** 3 * b ** 3 / (4 * mu * (a * a + b * b))
    else:
        a, b = shape[1:]; inside = (np.abs(x) < a) & (np.abs(y) < b); u, Q = rect(x, y, a, b)
    u = np.where(inside, u, 0)
    m = np.repeat(inside[:, :, None], nk, axis=2).astype(np.uint8)
    raw = os.path.join(tmp, 'mask.raw'); m.transpose(2, 1, 0).tofile(raw)
    inp = dict(mask=dict(raw=raw, dtype='uint8', dims=[ni, nj, nk], ijkToRAS=[[dx, 0, 0, 0], [0, dx, 0, 0], [0, 0, dx, 0], [0, 0, 0, 1]]), voxel=dx, axis='k', bodyForce=G, viscosity=mu, density=rho)
    a_, b_ = os.path.join(tmp, 'f_in.json'), os.path.join(tmp, 'f_out.json'); json.dump(inp, open(a_, 'w'))
    import time; t0 = time.time()
    subprocess.run(['deno', 'run', '-A', '--unstable-webgpu', run, 'flow3d', a_, b_], check=True, stdout=subprocess.DEVNULL, env=env)
    out = json.load(open(b_))
    v = np.fromfile(out['velocity']['raw'], dtype=np.float32).reshape(nk, nj, ni).transpose(2, 1, 0)
    err = np.sqrt(np.mean((v - u[:, :, None]) ** 2)) / u.max()
    errin = np.sqrt(np.mean((v - u[:, :, None])[m > 0] ** 2)) / u.max()
    print(f'{name:28s} Q err {out["flowRate"] / Q - 1:+.4f}  umax err {out["maxVelocity"] / u.max() - 1:+.4f}  field rms {err:.4f} (lumen only {errin:.4f})  steps {out["steps"]}  {time.time() - t0:.1f}s')
case('circle R=4vox', ('circle', 2.0), 0.5, 16, 16, 4, (7.3, 7.6))
case('circle R=6.3vox', ('circle', 3.15), 0.5, 24, 24, 8, (11.5, 11.5))
case('circle R=10vox', ('circle', 5.0), 0.5, 32, 32, 8, (15.5, 15.5))
case('circle R=10.4vox off', ('circle', 5.2), 0.5, 32, 32, 8, (15.2, 15.9))
case('circle R=20vox', ('circle', 4.0), 0.2, 48, 48, 16, (23.37, 23.71))
case('circle R=40vox', ('circle', 8.0), 0.2, 96, 96, 32, (47.5, 47.5))
case('ellipse 12x7vox', ('ellipse', 6.0, 3.5), 0.5, 40, 32, 8, (19.3, 15.6))
case('ellipse 25x10vox', ('ellipse', 5.0, 2.0), 0.2, 64, 32, 8, (31.5, 15.5))
case('rect 20x12 aligned', ('rect', 5.0, 3.0), 0.5, 32, 24, 8, (15.5, 11.5))
case('rect 20.6x12.4', ('rect', 5.15, 3.1), 0.5, 32, 24, 8, (15.5, 11.5))
case('square 31', ('rect', 3.1, 3.1), 0.2, 40, 40, 8, (19.5, 19.5))
