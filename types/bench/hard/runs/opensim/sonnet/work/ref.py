import sys, json, numpy as np, opensim as osim
def run(inp):
    m = osim.Model(inp["model"]); s = m.initSystem()
    cs = m.getCoordinateSet()
    out=[]
    mus=[m.getMuscles().get(i) for i in range(m.getMuscles().getSize())]
    for pose in inp["poses"]:
        s = m.initSystem() if False else s
        for i in range(cs.getSize()):
            c=cs.get(i)
            c.setValue(s, pose.get(c.getName(), c.getDefaultValue()), False)
        m.assemble(s)
        m.realizePosition(s)
        o={"bodies":{},"markers":{},"muscles":{}}
        bs=m.getBodySet()
        for i in range(bs.getSize()):
            b=bs.get(i); t=b.getTransformInGround(s)
            R=t.R(); o["bodies"][b.getName()]={"p":[t.p().get(k) for k in range(3)],"R":[[R.get(r,c) for c in range(3)] for r in range(3)]}
        ms=m.getMarkerSet()
        for i in range(ms.getSize()):
            mk=ms.get(i); v=mk.getLocationInGround(s); o["markers"][mk.getName()]=[v.get(k) for k in range(3)]
        for mu in mus:
            o["muscles"][mu.getName()]=mu.getGeometryPath().getLength(s)
        out.append(o)
    return {"poses":out}
if __name__=="__main__":
    json.dump(run(json.load(open(sys.argv[1]))), open(sys.argv[2],"w"))
