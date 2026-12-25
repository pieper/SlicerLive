import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json, warp as wp
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
print("N",B.N,"E",B.E,"vol0",B.vol0,"mass sum",B.mass.numpy().sum(), "rho V", 1000*1e-6*0+1000*0.1*0.01*0.01)
mask=sim.fixed_x0_pins(B,nx,ny,nz,dx); B.set_pins(mask,np.zeros((B.N,3)))
t=sim.tip_node(nog,nx,ny,nz); g=np.array([0,0,-9.81])
for s in range(1,40001):
    B.forces(g); P=B.power(); B.integrate(B.dt_stab,0.0,reset=1 if P<=0 else 0)
    if s%4000==0:
        u=B.positions()-B.rest_np; print(s, "tip z", u[t][2], "P",P, "maxF", np.abs(B.F.numpy()).max())
