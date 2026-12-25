import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
fac=float(sys.argv[1]); nsteps=int(sys.argv[2])
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
mask=sim.fixed_x0_pins(B,nx,ny,nz,dx); B.set_pins(mask,np.zeros((B.N,3)))
t=sim.tip_node(nog,nx,ny,nz); g=np.array([0,0,-9.81])
dt=B.dt_stab*fac
for s in range(1,nsteps+1):
    B.forces(g); P=B.power(); B.integrate(dt,0.0,reset=1 if P<=0 else 0)
    if s%max(1,nsteps//6)==0 or s<=3:
        u=B.positions()-B.rest_np
        print(s, "tip z %.4e"%u[t][2], "max|u| %.4e"%np.abs(u).max(), "maxF %.3e"%np.abs(B.F.numpy()).max(), flush=True)
