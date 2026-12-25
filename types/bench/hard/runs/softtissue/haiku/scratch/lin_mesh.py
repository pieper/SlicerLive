import numpy as np
def mesh(L,w,h,nx,ny,nz):
    xs=np.linspace(0,L,nx+1); ys=np.linspace(0,w,ny+1); zs=np.linspace(0,h,nz+1)
    X,Y,Z=np.meshgrid(xs,ys,zs,indexing='ij')
    P=np.stack([X.transpose(2,1,0).ravel(),Y.transpose(2,1,0).ravel(),Z.transpose(2,1,0).ravel()],1)
    idx=lambda i,j,k: i+(nx+1)*(j+(ny+1)*k)
    T=[]
    perms=[((1,0,0),(1,1,0)),((1,0,0),(1,0,1)),((0,1,0),(1,1,0)),((0,1,0),(0,1,1)),((0,0,1),(1,0,1)),((0,0,1),(0,1,1))]
    for k in range(nz):
        for j in range(ny):
            for i in range(nx):
                for a,b in perms:
                    T.append([idx(i,j,k),idx(i+a[0],j+a[1],k+a[2]),idx(i+b[0],j+b[1],k+b[2]),idx(i+1,j+1,k+1)])
    return P,np.array(T)
