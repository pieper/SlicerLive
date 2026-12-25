import sys,json
sys.path.insert(0,'.')
import sim, numpy as np
d=json.load(open('t/big.json'))
lab=np.fromfile(d["labels"],dtype=np.uint8)
X,T=sim.label_mesh(d["dims"],d["spacing"],lab)
s=sim.Sim(X,T,d["E"],d["nu"],d["density"],np.ones((len(X),3),np.float32))
for k in range(60):
    s.step(d["dt"],d["damping"],d["gravity"],ground=d["groundZ"])
    if k%3==2:
        P=s.pos();D=np.stack([P[T[:,1]]-P[T[:,0]],P[T[:,2]]-P[T[:,0]],P[T[:,3]]-P[T[:,0]]],axis=2)
        print(k+1,round(float((np.linalg.det(D)/6).sum()/s.volnp.sum()),4),round(P[:,2].min()+0.02,5),round(P[:,2].mean(),4))
