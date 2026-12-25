import sys; sys.path.insert(0,'/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku')
import numpy as np, sim, json, warp as wp
inp=json.load(open('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/static1.json'))
B,(nx,ny,nz,dx,dy,dz),nog,gof=sim.make_box(inp)
B.forces([0,0,0])
H=B.H.numpy(); print("max |H| at rest", np.abs(H).max(), "max|F|", np.abs(B.F.numpy()).max())
gl=B.gl.numpy(); print("gl sum per element (should be 0):", np.abs(gl.reshape(-1,4,3).sum(1)).max())
print("vol min", B.vol.numpy().min())
# check partition of unity of gradients: sum_a G_a = 0 at rest -> check via H sums per element
e=0; print("H elem0 sum", H[10*e:10*e+10].sum(0))
# check conn validity
c=B.conn_np.reshape(-1,10); print("conn range", c.min(), c.max(), B.N, "unique nodes used", len(np.unique(c)))
