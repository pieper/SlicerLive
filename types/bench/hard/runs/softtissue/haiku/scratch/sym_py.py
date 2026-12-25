import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
rng=np.random.default_rng(0)
p=rng.uniform(-.5,.5,(B.N,3)); q=rng.uniform(-.5,.5,(B.N,3))
Kp=sim.linear_K(B,p); Kq=sim.linear_K(B,q)
print("py: q.Kp", float((q*Kp).sum()), "p.Kq", float((p*Kq).sum()))
print("py: p.Kp", float((p*Kp).sum()))
