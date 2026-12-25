import json, subprocess, os, numpy as np, time
here = os.path.dirname(os.path.abspath(__file__)); run = os.path.join(here, '..', 'run.ts'); tmp = os.path.join(here, 'tmp', 'big'); os.makedirs(tmp, exist_ok=True)
mu, G = 0.0035, 0.02; n, nk, R, dx = 200, 100, 90.3, 0.1
i, j = np.meshgrid(np.arange(n), np.arange(n), indexing='ij'); x = i - 99.5; y = j - 99.5
inside = x * x + y * y < R * R; u = G / (4 * mu) * (R * R - x * x - y * y) * dx * dx; Q = np.pi * G * (R * dx) ** 4 / (8 * mu); u = np.where(inside, u, 0)
m = np.repeat(inside[:, :, None], nk, axis=2).astype(np.uint8); raw = os.path.join(tmp, 'mask.raw'); m.transpose(2, 1, 0).tofile(raw)
inp = dict(mask=dict(raw=raw, dtype='uint8', dims=[n, n, nk]), voxel=dx, axis='k', bodyForce=G, viscosity=mu, density=0.00106)
a_, b_ = os.path.join(tmp, 'f_in.json'), os.path.join(tmp, 'f_out.json'); json.dump(inp, open(a_, 'w')); t0 = time.time()
subprocess.run(['deno', 'run', '-A', '--unstable-webgpu', run, 'flow3d', a_, b_], check=True)
out = json.load(open(b_)); v = np.fromfile(out['velocity']['raw'], dtype=np.float32).reshape(nk, n, n).transpose(2, 1, 0)
print('big Q err', out['flowRate'] / Q - 1, 'rms', np.sqrt(np.mean((v - u[:, :, None]) ** 2)) / u.max(), out['steps'], out['converged'], time.time() - t0, 's')
