import sys, json, numpy as np
ref=json.load(open(sys.argv[1]))["poses"]; got=json.load(open(sys.argv[2]))["poses"]
wr=set(json.load(open("wrap.json")))
tolw=[0,0];tolnw=[0,0]
bad={}
for r,g in zip(ref,got):
    for k,v in r["muscles"].items():
        e=abs(v-g["muscles"][k]); t=tolw if k in wr else tolnw
        t[1]+=1; t[0]+= e<=1e-3
        bad.setdefault(k,[]).append(e)
print("wrap frac",tolw[0]/tolw[1],"nonwrap",tolnw[0]/tolnw[1])
for k,es in sorted(bad.items(), key=lambda kv:-np.mean(np.array(kv[1])>1e-3))[:14]: print(k,"max",max(es),"frac>1mm",np.mean(np.array(es)>1e-3))
