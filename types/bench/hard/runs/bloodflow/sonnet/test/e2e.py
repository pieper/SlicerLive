import json,subprocess,sys,numpy as np,os
d=os.path.dirname(os.path.abspath(__file__)); R=os.path.dirname(d); repo=os.path.abspath(R+'/../../../../..')
nm=sys.argv[1]
def run(verb,i,o): subprocess.run(["deno","run","-A","--unstable-webgpu",R+"/run.ts",verb,i,o],cwd=repo,check=True,stdout=subprocess.DEVNULL)
run("tree",f"{d}/{nm}_out.json",f"{d}/{nm}_tree.json")
tree=json.load(open(f"{d}/{nm}_tree.json")); truth=json.load(open(f"{d}/{nm}_truth.json"))['tree']
def split(t):
    inp=dict(tree=t,viscosity=0.0035,inflow=1000.0,outlets=[dict(node=o,resistance=0.0,pressure=0.0) for o in t['outlets']])
    json.dump(inp,open(f"{d}/_s_in.json","w")); run("steady",f"{d}/_s_in.json",f"{d}/_s_out.json")
    r=json.load(open(f"{d}/_s_out.json")); flow=r['flow']
    res=[]
    for o in t['outlets']:
        q=0
        for s,f in zip(t['segments'],flow):
            if s['b']==o: q+=f
            if s['a']==o: q-=f
        res.append(q)
    return np.array(res)
a=split(tree);b=split(truth)
pa=np.array([tree['nodes'][o] for o in tree['outlets']]);pb=np.array([truth['nodes'][o] for o in truth['outlets']])
print(nm,"mine nodes",len(tree['nodes']),"segs",len(tree['segments']),"truth",len(truth['nodes']))
for j,p in enumerate(pb):
    k=np.argmin(np.linalg.norm(pa-p,axis=1)); print("  true outlet frac %.3f  mine %.3f  ratio %.3f"%(b[j]/b.sum(),a[k]/a.sum(),(a[k]/a.sum())/(b[j]/b.sum())))
