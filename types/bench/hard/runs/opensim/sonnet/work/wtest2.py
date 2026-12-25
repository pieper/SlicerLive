import json, opensim as o, sys
inp=json.load(open("in_R2.json")); pose=inp["poses"][int(sys.argv[2])]; mname=sys.argv[1]
m=o.Model(inp["model"]); s=m.initSystem(); cs=m.getCoordinateSet()
for i in range(cs.getSize()):
    c=cs.get(i); c.setValue(s,pose.get(c.getName(),c.getDefaultValue()),False)
m.assemble(s); m.realizePosition(s)
gp=m.getMuscles().get(mname).getGeometryPath()
print(gp.getLength(s))
cp=gp.getCurrentPath(s)
for i in range(cp.getSize()):
    p=cp.get(i); v=p.getLocationInGround(s); print(i,p.getName(),[round(v.get(k),5) for k in range(3)])
