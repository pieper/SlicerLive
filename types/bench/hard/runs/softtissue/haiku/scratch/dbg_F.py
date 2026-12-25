import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
pos=B.rest_np.astype(float); c=B.conn_np.reshape(-1,10); gl=B.gl.numpy().reshape(-1,4,3).astype(float)
a_,b_=0.5854101966249685,0.1381966011250105
qs=[(a_,b_,b_,b_),(b_,a_,b_,b_),(b_,b_,a_,b_),(b_,b_,b_,a_)]
def grads(l,g):
    out=np.zeros((10,3))
    for a in range(4): out[a]=(4*l[a]-1)*g[a]
    p=[(0,1),(1,2),(0,2),(0,3),(1,3),(2,3)]
    for m,(i,j) in enumerate(p):
        out[4+m]=4*l[j]*g[i]+4*l[i]*g[j]
    return out
def Fmat(e,l):
    X=pos[c[e]]; G=grads(l,gl[e])
    return X.T@G   # F_ij = sum_a X_a,i G_a,j
for e in [0,5]:
    for l in qs:
        F=Fmat(e,l)
        print("elem",e,"F-I max", np.abs(F-np.eye(3)).max())
# shape function partition of unity check of gradient: sum_a grad N_a = 0
print("sum grads", np.abs(grads(qs[0],gl[0]).sum(0)).max())
