import sys,time
sys.path.insert(0,'.')
import sim, numpy as np
size=[1,.1,.1]
sm,X,cells=sim.make_beam(size,1e8,.3,1000)
print(cells,len(X),sm.nt)
dt=1/(5*200)
sm.static_newton((0,0,-9.81),1)
t=time.time(); its=sm.step(dt,0,(0,0,0),tol=1e-6); print("step",time.time()-t,its)
t=time.time(); its=sm.step(dt,0,(0,0,0),tol=1e-6); print("step",time.time()-t,its)
import warp as wp
t=time.time()
for i in range(20): sm.elem_sum(sm.p,1,1.0,dt*dt,1,sm.ap)
print("applyA",(time.time()-t)/20)
t=time.time()
for i in range(20): sm.dot(sm.p,sm.ap,1)
print("dot",(time.time()-t)/20)
