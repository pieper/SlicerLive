import json, opensim as o, sys
inp=json.load(open("in_R2.json")); pose=inp["poses"][int(sys.argv[2])]; mname=sys.argv[1]
def run(act):
    m=o.Model(inp["model"])
    for b in range(m.getBodySet().getSize()):
        bd=m.getBodySet().get(b)
        for k in range(bd.getWrapObjectSet().getSize()):
            w=bd.getWrapObjectSet().get(k)
            if act is not None: w.set_active(w.getName() in act)
    s=m.initSystem(); cs=m.getCoordinateSet()
    for i in range(cs.getSize()):
        c=cs.get(i); c.setValue(s,pose.get(c.getName(),c.getDefaultValue()),False)
    m.assemble(s); m.realizePosition(s)
    gp=m.getMuscles().get(mname).getGeometryPath()
    names=[gp.getWrapSet().get(j).getWrapObjectName() for j in range(gp.getWrapSet().getSize())]
    return gp.getLength(s),names
l,names=run(None); print("all",l,names)
for n in names: print(n,run([n])[0])
print("none",run([])[0])
