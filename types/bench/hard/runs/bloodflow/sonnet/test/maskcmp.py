import numpy as np,json,sys
d=sys.argv[1]; nm=sys.argv[2]
inp=json.load(open(d+nm+".json")); N=inp['volume']['dims']; M=np.array(inp['volume']['ijkToRAS'])
tr=json.load(open(d+nm+"_truth.json")); nodes=np.array(tr['tree']['nodes'])
ii,jj,kk=np.meshgrid(*[np.arange(n) for n in N],indexing='ij')
P=(np.stack([ii,jj,kk,np.ones_like(ii)],-1)@M.T)[...,:3]
inside=np.zeros(N,bool);seg=-np.ones(N,int)
for si,(a,b,ra,rb) in enumerate(tr['segs']):
    A=nodes[a];B=nodes[b];ab=B-A;t=np.clip(((P-A)@ab)/(ab@ab),0,1);dd=np.linalg.norm(P-(A+t[...,None]*ab),axis=-1);m=dd<=ra+(rb-ra)*t
    seg[m]=si;inside|=m
for k in ('cand','open','comp'):
    a=np.fromfile(d+f"{nm}dbg.{k}",dtype=np.uint8).reshape(N[2],N[1],N[0]).transpose(2,1,0).astype(bool)
    print(k,a.sum(),"truth",inside.sum(),"recall %.3f prec %.3f"%((a&inside).sum()/inside.sum(),(a&inside).sum()/a.sum()))
    print("  per seg recall",[round(float((a&(seg==s)).sum()/max(1,(seg==s).sum())),2) for s in range(len(tr['segs']))])
