import numpy as np, json, sys, os
from scipy.special import jv
d=os.path.dirname(os.path.abspath(__file__))
def case(name, mask, dx, G, mu, rho, exact_w=None):
    mask=mask.astype(np.uint8)
    open(f"{d}/{name}.mask","wb").write(mask.astype(np.uint8).tobytes(order='F') if False else np.ascontiguousarray(mask.transpose(2,1,0)).tobytes())
    json.dump(dict(mask=dict(raw=f"{d}/{name}.mask",dtype="uint8",dims=list(mask.shape),ijkToRAS=np.eye(4).tolist()),voxel=dx,axis="k",bodyForce=G,viscosity=mu,density=rho),open(f"{d}/{name}.json","w"))
mu,rho=0.0035,0.00106
nz=6
# circle R=3 mm, dx 0.25 -> 12 voxels
def circle(R,dx,n):
    c=(n-1)/2; x=(np.arange(n)-c)*dx; X,Y=np.meshgrid(x,x,indexing='ij'); return (X**2+Y**2)<=R*R, X, Y
for name,R,dx,n in (("circ",3.0,0.25,32),("circS",1.0,0.125,24),("circB",3.0,0.0833333,80)):
    m,X,Y=circle(R,dx,n); m3=np.repeat(m[:,:,None],nz,2); case(name,m3,dx,0.05,mu,rho)
    np.save(f"{d}/{name}_exact.npy",np.where(m,0.05*(R*R-X**2-Y**2)/(4*mu),0)); 
    open(f"{d}/{name}_Q","w").write(str(np.pi*R**4*0.05/(8*mu)))
# ellipse a=4,b=2 : w = G/(2mu) a²b²/(a²+b²) (1-x²/a²-y²/b²)
dx=0.25;n=40;a,b=4.0,2.0
c=(n-1)/2;x=(np.arange(n)-c)*dx;X,Y=np.meshgrid(x,x,indexing='ij');m=(X/a)**2+(Y/b)**2<=1
case("ell",np.repeat(m[:,:,None],nz,2),dx,0.05,mu,rho)
np.save(f"{d}/ell_exact.npy",np.where(m,0.05/(2*mu)*a*a*b*b/(a*a+b*b)*(1-(X/a)**2-(Y/b)**2),0))
open(f"{d}/ell_Q","w").write(str(np.pi*a**3*b**3*0.05/(4*mu*(a*a+b*b))))
# rectangle 6x3 mm: series
dx=0.25;nx,ny=24,12; A,B=nx*dx,ny*dx
xs=(np.arange(nx)+.5)*dx; ys=(np.arange(ny)+.5)*dx; X,Y=np.meshgrid(xs,ys,indexing='ij')
w=np.zeros_like(X); Q=0
for k in range(1,200,2):
    w+=4*0.05*A*A/(mu*np.pi**3)*(1/k**3)*(1-np.cosh(k*np.pi*(Y-B/2)/A)/np.cosh(k*np.pi*B/(2*A)))*np.sin(k*np.pi*X/A)
    Q+=0
case("rect",np.ones((nx,ny,nz)),dx,0.05,mu,rho)
np.save(f"{d}/rect_exact.npy",w)
Qr=w.sum()*dx*dx
open(f"{d}/rect_Q","w").write(str(Qr))
