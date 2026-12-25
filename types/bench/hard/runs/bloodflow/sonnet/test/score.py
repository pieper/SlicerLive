import json,sys,os,numpy as np
from scipy.spatial import cKDTree
d=os.path.dirname(os.path.abspath(__file__)); nm=sys.argv[1]
out=json.load(open(f"{d}/{nm}_out.json")); tr=json.load(open(f"{d}/{nm}_truth.json")); sp=tr['sp']
nodes=np.array(tr['tree']['nodes']); T=[];TR=[]
for a,b,ra,rb in tr['segs']:
    n=int(np.linalg.norm(nodes[b]-nodes[a])/0.2)+1
    for t in np.linspace(0,1,n): T.append(nodes[a]+t*(nodes[b]-nodes[a])); TR.append(ra+(rb-ra)*t)
T=np.array(T);TR=np.array(TR)
pts=[];rad=[]
for b in out['branches']:
    pts+=b['points']; rad+=b['radii']
pts=np.array(pts);rad=np.array(rad)
tol=1.5*sp
dm,im=cKDTree(pts).query(T); dt,it=cKDTree(T).query(pts)
print(nm,"truth covered %.3f"%np.mean(dm<=tol),"mine near truth %.3f"%np.mean(dt<=tol),"outlets",len(out['outlets']),"truth outlets",len(tr['tree']['outlets']))
good=dt<=tol
err=(rad[good]-TR[it[good]])/TR[it[good]]
print(" radius mean rel err %.3f  mean |err| %.3f  (mean abs mm %.3f)"%(err.mean(),np.abs(err).mean(),np.abs(rad[good]-TR[it[good]]).mean()), "mean radius ratio", rad[good].mean()/TR[it[good]].mean())
# outlets vs truth
to=nodes[tr['tree']['outlets']]; 
for o in out['outlets']:
    print("  outlet dist to nearest true outlet %.2f"%np.min(np.linalg.norm(to-np.array(o),axis=1)))
if len(sys.argv)>2:
    bad=T[dm>tol]; print("uncovered truth pts:",len(bad)); 
    # group by z
    import collections
    print(np.round(bad[::max(1,len(bad)//25)],1).tolist())
    badm=pts[dt>tol]; print("mine far from truth:",len(badm)); print(np.round(badm[::max(1,len(badm)//25)],1).tolist())
