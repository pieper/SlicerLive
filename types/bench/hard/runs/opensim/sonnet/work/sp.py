import opensim as o, numpy as np
from scipy.interpolate import CubicSpline
def t(xs,ys,qs):
    f=o.SimmSpline(); 
    for x,y in zip(xs,ys): f.addPoint(x,y)
    r=[]
    for q in qs:
        r.append(f.calcValue(o.Vector([q])))
    return r
xs=[-2.0944,-1.99997,-1.5708,-1.45752,-1.39626,-1.0472,-0.698132,-0.526391,-0.349066,-0.174533,0,0.00017453,0.00034907,0.0279253,0.0872665,0.174533,2.0944]
ys=[0.0155805,0.0179938,0.0275081,0.0296564,0.0307615,0.0365695,0.0422074,0.0450902,0.048391,0.0534299,0.0617576,0.0617669,0.0617762,0.0633083,0.066994,0.0733035,0.0573481]
qs=[-2.5,-2.0944,-1.7,-0.3,0.0001,0.1,1.0,2.0944,2.5]
a=t(xs,ys,qs); cs=CubicSpline(xs,ys,bc_type='natural')
for q,v in zip(qs,a): print(q,v,float(cs(q)))
print(t([0,1,2],[0,1,0],[-1,0.5,1.5,3]), t([0,1],[1,3],[-1,.5,2]))
print("nak")
cs=CubicSpline(xs,ys,bc_type='not-a-knot')
for q,v in zip(qs,a): 
    qq=min(max(q,xs[0]),xs[-1]); e=0
    if q!=qq: e=float(cs(qq,1))*(q-qq)
    print(q,v,float(cs(qq))+e)
