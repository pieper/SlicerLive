import numpy as np, scipy.sparse as sp, scipy.sparse.linalg as spl, sys
from lin_mesh import mesh
def solve(L,w,h,E,nu,rho,g,nx,ny,nz):
    P,T=mesh(L,w,h,nx,ny,nz)
    lam=E*nu/((1+nu)*(1-2*nu)); mu=E/(2*(1+nu))
    n=len(P); ndof=3*n
    C=np.array([[lam+2*mu,lam,lam,0,0,0],[lam,lam+2*mu,lam,0,0,0],[lam,lam,lam+2*mu,0,0,0],[0,0,0,mu,0,0],[0,0,0,0,mu,0],[0,0,0,0,0,mu]])
    rows=[];cols=[];vals=[]; f=np.zeros(ndof)
    for t in T:
        X=P[t]; D=(X[1:]-X[0]).T
        V=abs(np.linalg.det(D))/6
        Bm=np.linalg.inv(D)
        G=np.zeros((4,3)); G[1:]=Bm; G[0]=-Bm.sum(0)
        B=np.zeros((6,12))
        for a in range(4):
            gx,gy,gz=G[a]
            B[:,3*a:3*a+3]=np.array([[gx,0,0],[0,gy,0],[0,0,gz],[gy,gx,0],[0,gz,gy],[gz,0,gx]])
        Ke=V*B.T@C@B
        dof=np.array([[3*a,3*a+1,3*a+2] for a in t]).ravel()
        rows+=np.repeat(dof,12).tolist(); cols+=np.tile(dof,12).tolist(); vals+=Ke.ravel().tolist()
        for a in t: f[3*a:3*a+3]+=rho*V/4*np.array(g)
    K=sp.csr_matrix((vals,(rows,cols)),shape=(ndof,ndof))
    fixed=[3*i+c for i,p in enumerate(P) if p[0]<1e-12 for c in range(3)]
    free=np.setdiff1d(np.arange(ndof),fixed)
    u=np.zeros(ndof); u[free]=spl.spsolve(K[free][:,free].tocsc(),f[free])
    tip=[i for i,p in enumerate(P) if abs(p[0]-L)<1e-12 and abs(p[1]-w/2)<1e-12 and abs(p[2]-h/2)<1e-12]
    return -u[3*tip[0]+2]
if __name__=="__main__":
    E=float(sys.argv[2]); nu=float(sys.argv[1]); rho=1000; g=[0,0,-9.81]
    L=0.1; h=0.01; w=0.01
    I=w*h**3/12; A=w*h
    theory=rho*9.81*A*L**4/(8*E*I)
    print("theory",theory)
    for nx,ny,nz in [(10,2,2),(20,2,2),(20,4,4),(40,4,4),(40,6,6),(60,8,8)]:
        d=solve(L,w,h,E,nu,rho,g,nx,ny,nz)
        print(nx,ny,nz,"tip",d,"ratio",d/theory)
