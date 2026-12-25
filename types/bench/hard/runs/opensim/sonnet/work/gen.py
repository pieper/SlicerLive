import sys, json, random, opensim as osim
model, n, seed = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]); frac=float(sys.argv[4]) if len(sys.argv)>4 else 1.0
random.seed(seed)
m=osim.Model(model); m.initSystem(); cs=m.getCoordinateSet()
dep=set()
for i in range(m.getConstraintSet().getSize()):
    c=m.getConstraintSet().get(i)
    dep.add(osim.CoordinateCouplerConstraint.safeDownCast(c).getDependentCoordinateName())
poses=[]
for k in range(n):
    p={}
    for i in range(cs.getSize()):
        c=cs.get(i)
        if c.getName() in dep: continue
        lo,hi=c.getRangeMin(),c.getRangeMax(); mid=(lo+hi)/2; h=(hi-lo)/2*frac
        if c.getName().startswith("pelvis_t"): lo,hi=c.getDefaultValue()-.1,c.getDefaultValue()+.1; mid=(lo+hi)/2;h=.1
        p[c.getName()]=random.uniform(mid-h,mid+h)
    poses.append(p)
json.dump({"model":model,"poses":poses},open(sys.argv[5] if len(sys.argv)>5 else "/dev/stdout","w"))
