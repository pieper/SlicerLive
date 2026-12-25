import sys,json,math,time
sys.path.insert(0,'.')
import sim
cases=[([1,.1,.1],.3),([1,.1,.05],.3),([1,.05,.1],.0),([2,.1,.1],.3),([1,.2,.1],.2)]
for size,nu in cases:
    E=1e8;rho=1000
    d={"size":size,"E":E,"nu":nu,"density":rho,"gravity":[0,0,-9.81]}
    t=time.time(); out,s,X=sim.do_static(d)
    A=size[1]*size[2];I=size[1]*size[2]**3/12
    th=rho*9.81*A*size[0]**4/(8*E*I)
    print(size,nu,len(X),round(out["tipDeflection"]/th,4),round(time.time()-t,1),flush=True)
