import opensim as o, json
m=o.Model("/Users/pieper/slicer/SlicerLive/types/bench/hard/data/opensim/Rajagopal2016.osim"); m.initSystem()
d={}
for i in range(m.getMuscles().getSize()):
    mu=m.getMuscles().get(i); ws=mu.getGeometryPath().getWrapSet()
    if ws.getSize(): d[mu.getName()]=[(ws.get(j).getWrapObjectName(),ws.get(j).getMethod(),) for j in range(ws.getSize())]
json.dump(d,open("wrap.json","w")); print(len(d)); 
for k,v in d.items(): print(k,v)
