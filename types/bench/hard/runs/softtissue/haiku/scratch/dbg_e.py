import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
pos=B.rest_np.astype(float); c=B.conn_np.reshape(-1,10)
e=2393
print("conn", c[e])
print("corner pos", pos[c[e,:4]])
print("mid pos", pos[c[e,4:]])
a_,b_=0.5854101966249685,0.1381966011250105
gl=B.gl.numpy().reshape(-1,4,3).astype(float)
p=[(0,1),(1,2),(0,2),(0,3),(1,3),(2,3)]
X=pos[c[e]]
# expected mid positions
for m,(i,j) in enumerate(p):
    print("mid", m, "err", np.abs(X[4+m]-0.5*(X[i]+X[j])).max())
print("gl", gl[e])
print("vol", B.vol.numpy()[e])
def grads(l,g):
    out=np.zeros((10,3))
    for a in range(4): out[a]=(4*l[a]-1)*g[a]
    for m,(i,j) in enumerate(p): out[4+m]=4*l[j]*g[i]+4*l[i]*g[j]
    return out
qs=[(a_,b_,b_,b_),(b_,a_,b_,b_),(b_,b_,a_,b_),(b_,b_,b_,a_)]
for l in qs:
    G=grads(l,gl[e]); F=X.T@G
    print("F-I", np.abs(F-np.eye(3)).max(), "sum G", np.abs(G.sum(0)).max())
