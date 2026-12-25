import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/stretch1.json'))
L,w,h=inp["size"]; eps=inp["strain"]
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
mask=np.zeros((B.N,3)); val=np.zeros((B.N,3))
xs=B.rest_np[:,0].astype(np.float64)
mask[np.abs(xs)<1e-9,0]=1.0
mask[np.abs(xs-L)<1e-9,0]=1.0
val[np.abs(xs-L)<1e-9,0]=eps*L
print("mask count", mask.sum(), "val max", val.max(), "xs range", xs.min(), xs.max(), L)
B.set_pins(mask,val)
print("pinval max", B.pinval.numpy().max(), "pinmask sum", B.pinmask.numpy().sum())
