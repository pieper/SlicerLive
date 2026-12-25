from lin_test import solve
import numpy as np, time
E=1e7; nu=0.3; rho=1000; g=[0,0,-9.81]; L=0.1; h=0.01; w=0.01
I=w*h**3/12; A=w*h; theory=rho*9.81*A*L**4/(8*E*I)
for nx,ny,nz in [(40,8,8),(20,12,12),(80,4,4),(40,12,12),(100,6,6)]:
    t=time.time(); d=solve(L,w,h,E,nu,rho,g,nx,ny,nz); print(nx,ny,nz,"ratio %.4f"%(d/theory), "%.1fs"%(time.time()-t), flush=True)
