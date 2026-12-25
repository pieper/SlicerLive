import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json, scipy.linalg as sl
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/modal1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
mask=sim.fixed_x0_pins(B,nx,ny,nz,dx); B.set_pins(mask,np.zeros((B.N,3)))
pinm=B.pinmask.numpy().astype(float).reshape(-1)
free=np.nonzero(pinm<0.5)[0]
n=3*B.N
print("total mass", B.mass.numpy().sum(), "expected", 1000*0.1*0.01*0.01, "tets", B.E, "nodes", B.N)
K=np.zeros((len(free),len(free)))
for j,d in enumerate(free):
    v=np.zeros(n); v[d]=1.0
    K[:,j]=sim.linear_K(B,v.reshape(-1,3)).reshape(-1)[free]
M=np.repeat(B.mass.numpy().astype(float),3)[free]
w,V=sl.eigh(K,np.diag(M))
f=np.sqrt(np.abs(w))/(2*np.pi)
print("lowest freqs (Hz):", f[:6])
