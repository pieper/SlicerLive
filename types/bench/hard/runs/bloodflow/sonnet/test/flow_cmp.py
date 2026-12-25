import json,sys,numpy as np,os
d=os.path.dirname(os.path.abspath(__file__)); nm=sys.argv[1]
o=json.load(open(f"{d}/{nm}_out.json")); inp=json.load(open(f"{d}/{nm}.json"))
dims=inp['mask']['dims']; v=np.fromfile(o['velocity']['raw'],dtype=np.float32).reshape(dims[2],dims[1],dims[0]).transpose(2,1,0)
ex=np.load(f"{d}/{nm}_exact.npy"); Q=float(open(f"{d}/{nm}_Q").read())
print(nm,"Q ratio",o['flowRate']/Q,"maxV ratio",o['maxVelocity']/ex.max(), "rms/max", np.sqrt(np.mean((v[:,:,0]-ex)**2))/ex.max(), "rms over fluid", np.sqrt(np.mean((v[:,:,0][ex>0]-ex[ex>0])**2))/ex.max())
