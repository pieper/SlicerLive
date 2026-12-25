import json,sys,numpy as np
from scipy.spatial import cKDTree
d='.'; nm=sys.argv[1]
out=json.load(open(f"{nm}_out.json")); tr=json.load(open(f"{nm}_truth.json"))
nodes=np.array(tr['tree']['nodes']); T=[];TR=[]
for a,b,ra,rb in tr['segs']:
    n=int(np.linalg.norm(nodes[b]-nodes[a])/0.2)+1
    for t in np.linspace(0,1,n): T.append(nodes[a]+t*(nodes[b]-nodes[a])); TR.append(ra+(rb-ra)*t)
T=np.array(T);TR=np.array(TR);kd=cKDTree(T)
for bi,b in enumerate(out['branches']):
    p=np.array(b['points']);r=np.array(b['radii']);dd,ii=kd.query(p);tr_=TR[ii]
    e=(r-tr_)/tr_
    print(bi,len(p),"dist mean %.2f"%dd.mean(),"relerr by decile:",np.round([e[k*len(e)//8:(k+1)*len(e)//8].mean() for k in range(8)],2),"true r %.2f-%.2f"%(tr_.min(),tr_.max()))
