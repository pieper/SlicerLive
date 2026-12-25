import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
B.forces(np.zeros(3))
H=B.H.numpy(); F=B.F.numpy()
print("rest max|H|", np.abs(H).max(), "max|F|", np.abs(F).max())
gl=B.gl.numpy().reshape(-1,4,3)
print("vol min/max", B.vol.numpy().min(), B.vol.numpy().max())
# gradient check: sum over the 10 nodes of an element of grad N_a must be zero
print("gl sums", np.abs(gl.sum(1)).max())
# lambda gradient consistency: grad lambda_k . (X_k - X_0) should be delta
pos=B.rest_np.astype(float); c=B.conn_np.reshape(-1,10)
e=0; X=pos[c[e,:4]]
for k in range(1,4):
    print("grad lam", k, "dot with edge to vertex", [float(gl[e,k]@(X[j]-X[0])) for j in range(4)])
