import numpy as np
from lin_mesh import mesh
P,T=mesh(0.1,0.01,0.01,4,2,2)
vol=0
for t in T:
    X=P[t]; V=np.linalg.det((X[1:]-X[0]).T)/6; vol+=abs(V)
    if V<0: print("neg",V)
print("vol",vol, 0.1*0.01*0.01, len(T))
print("maxnode", P.max(0), P.min(0))
