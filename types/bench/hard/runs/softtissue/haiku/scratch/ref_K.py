import numpy as np
d='/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/'
E=1e7; nu=0.3; lam=E*nu/((1+nu)*(1-2*nu)); mu=E/(2*(1+nu))
gl=np.fromfile(d+'ts_gl.bin',dtype=np.float32).reshape(-1,4,3).astype(np.float64)
vol=np.fromfile(d+'ts_vol.bin',dtype=np.float32).astype(np.float64)
conn=np.fromfile(d+'ts_conn.bin',dtype=np.float32).view(np.uint32).reshape(-1,10)
N=conn.max()+1
p=np.fromfile(d+'st_p.bin',dtype=np.float32).reshape(-1,3).astype(np.float64)
Ap_gpu=np.fromfile(d+'st_Ap.bin',dtype=np.float32).reshape(-1,3)
a_,b_=0.5854101966249685,0.1381966011250105
qs=[(a_,b_,b_,b_),(b_,a_,b_,b_),(b_,b_,a_,b_),(b_,b_,b_,a_)]
pe=[(0,1),(1,2),(0,2),(0,3),(1,3),(2,3)]
def grads(l,g):
    out=np.zeros((10,3))
    for a in range(4): out[a]=(4*l[a]-1)*g[a]
    for m,(i,j) in enumerate(pe): out[4+m]=4*l[j]*g[i]+4*l[i]*g[j]
    return out
Kp=np.zeros((N,3))
for e in range(len(conn)):
    vloc=p[conn[e]]
    H=np.zeros((10,3))
    for l in qs:
        G=grads(l,gl[e])
        U=vloc.T@G            # U_ij = sum_a v_a,i G_a,j
        eps=0.5*(U+U.T)
        P=2*mu*eps+lam*np.trace(eps)*np.eye(3)
        for a in range(10): H[a]+=-(vol[e]/4)*(P@G[a])
    for a in range(10): Kp[conn[e,a]]+=-H[a]
print("ref vs gpu max diff", np.abs(Kp-Ap_gpu).max(), "ref max", np.abs(Kp).max())
print("ref node0", Kp[0], "gpu", Ap_gpu[0])
print("ref symmetric? q.K p vs p.K q (python-free)")
