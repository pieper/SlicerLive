import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
d='/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/'
pr=np.fromfile(d+'st_p.bin',dtype=np.float32).reshape(-1,3)
Hts=np.fromfile(d+'ts_H.bin',dtype=np.float32).reshape(-1,10,3)
ap_py=sim.linear_K(B,pr.astype(np.float64))
Hpy=B.H.numpy().reshape(-1,10,3)
print("H max diff", np.abs(Hts-Hpy).max(), "scale", np.abs(Hpy).max())
e=0
print("ts H e0 node0..2", Hts[e,:3], "\npy", Hpy[e,:3])
print("py lam", B.lame_l, B.lame_m)
