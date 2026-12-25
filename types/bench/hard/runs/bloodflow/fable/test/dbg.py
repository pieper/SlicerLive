import sys, json, numpy as np
sys.path.insert(0, 'test'); import phantom as ph
seed = int(sys.argv[1]); kw = dict(a.split('=') for a in sys.argv[2:]); kw = {k: (v if k in ('caps','tag') else int(v) if k in ('n','bone') else float(v)) for k, v in kw.items()}
inp, truth, info = ph.build(seed, **kw); vox = info['vox']
out = json.load(open(info['tmp'] + '/extract_out.json'))
for i, v in enumerate(truth['vessels']): print('vessel', i, 'r', round(v['r'] / vox, 1), 'pts(vox)', (np.array(v['pts']) / vox).round(1).tolist())
for i, b in enumerate(out['branches']): p = np.array(b['points']) / vox; print('branch', i, 'path', b['path'], 'n', len(p), 'start', p[0].round(1), 'end', p[-1].round(1), 'r', round(float(np.median(b['radii'])) / vox, 2))
vi = int(sys.argv[1 + len(kw) + 1]) if len(sys.argv) > 2 + len(kw) else 1
