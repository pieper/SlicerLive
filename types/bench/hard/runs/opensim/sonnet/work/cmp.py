import sys, json, numpy as np
ref=json.load(open(sys.argv[1]))["poses"]; got=json.load(open(sys.argv[2]))["poses"]
wrapfile=sys.argv[3] if len(sys.argv)>3 else None
wrapset=set(json.load(open(wrapfile))) if wrapfile else set()
bp=br=mk=0; ok=tot=0; bad={}
for r,g in zip(ref,got):
    for b,v in r["bodies"].items():
        bp=max(bp,np.abs(np.array(v["p"])-np.array(g["bodies"][b]["p"])).max())
        br=max(br,np.abs(np.array(v["R"])-np.array(g["bodies"][b]["R"])).max())
    for k,v in r["markers"].items(): mk=max(mk,np.abs(np.array(v)-np.array(g["markers"][k])).max())
    for k,v in r["muscles"].items():
        tot+=1; e=abs(v-g["muscles"][k]); 
        bad.setdefault(k,[]).append(e)
print("body p max err (m)",bp,"R max",br,"marker max err",mk)
for tol in (1e-4,1e-3):
    n=sum(1 for k,es in bad.items() for e in es if e<=tol); print("muscles within",tol,n/tot)
for k,es in sorted(bad.items(), key=lambda kv:-max(kv[1]))[:12]: print(k,"max",max(es),"frac>1mm",np.mean(np.array(es)>1e-3))
