import numpy as np, json
d='/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/'
dyn={"size":[0.1,0.01,0.01],"cells":[4,2,2],"E":1e6,"nu":0.3,"density":1000,"gravity":[0,0,-9.81],"damping":0.5,"dt":1e-3,"steps":20,"fixed":"x0"}
json.dump(dyn,open(d+'dyn1.json','w'))
ni=nj=nk=16
k,j,i=np.meshgrid(np.arange(nk),np.arange(nj),np.arange(ni),indexing='ij')
lab=(((i-8)**2+(j-8)**2+(k-10)**2)<=16).astype(np.uint8)
lab.tofile(d+'labels.raw')
print("voxels", int(lab.sum()))
lb={"dims":[ni,nj,nk],"spacing":[0.002,0.002,0.002],"labels":d+'labels.raw',"E":2e5,"nu":0.45,"density":1000,"gravity":[0,0,-9.81],"groundZ":0.0,"damping":2.0,"dt":1e-4,"steps":3000}
json.dump(lb,open(d+'label1.json','w'))
