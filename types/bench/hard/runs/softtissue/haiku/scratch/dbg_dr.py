import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json, time
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
mask=sim.fixed_x0_pins(B,nx,ny,nz,dx); B.set_pins(mask,np.zeros((B.N,3)))
t=sim.tip_node(nog,nx,ny,nz); g=np.array([0,0,-9.81])
t0=time.time()
print("dt_stab", B.dt_stab, flush=True)
for s in range(1,15001):
    B.forces(g); P=B.power(); B.integrate(B.dt_stab,0.0,reset=1 if P<=0 else 0)
    if s%1500==0:
        u=B.positions()-B.rest_np
        print(s, "tip z %.6e"%u[t][2], "time %.1f"%(time.time()-t0), flush=True)
