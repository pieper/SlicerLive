import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
B.forces(np.zeros(3))
H=B.H.numpy().reshape(-1,10,3).astype(float)
pos=B.rest_np.astype(float); c=B.conn_np.reshape(-1,10); gl=B.gl.numpy().reshape(-1,4,3).astype(float)
vol=B.vol.numpy().astype(float)
a_,b_=0.5854101966249685,0.1381966011250105
qs=[(a_,b_,b_,b_),(b_,a_,b_,b_),(b_,b_,a_,b_),(b_,b_,b_,a_)]
p=[(0,1),(1,2),(0,2),(0,3),(1,3),(2,3)]
def grads(l,g):
    out=np.zeros((10,3))
    for a in range(4): out[a]=(4*l[a]-1)*g[a]
    for m,(i,j) in enumerate(p): out[4+m]=4*l[j]*g[i]+4*l[i]*g[j]
    return out
lam,mu=B.lame_l,B.lame_m
worst=0; wi=None
for e in range(B.E):
    X=pos[c[e]]; Hn=np.zeros((10,3))
    for l in qs:
        G=grads(l,gl[e]); F=X.T@G; J=np.linalg.det(F); FiT=np.linalg.inv(F).T
        P=mu*(F-FiT)+lam*np.log(J)*FiT
        for a in range(10): Hn[a]+=-(vol[e]/4)*(P@G[a])
    d=np.abs(Hn-H[e]).max()
    if d>worst: worst=d; wi=e
print("max |H_warp - H_numpy64| at rest:", worst, "elem", wi, "max |H_numpy64|", np.abs(Hn).max())
print("warp H elem wi max", np.abs(H[wi]).max())
