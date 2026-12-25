import numpy as np, json, sys, os
from scipy.ndimage import gaussian_filter
d=os.path.dirname(os.path.abspath(__file__))
def make(seed, name, gap=2.0, bone_hu=1100, depth0=3, sp=0.7, N=(120,120,120), sigma=0.8, noise=20, bone=True, flip=True, r0=3.5):
    rng=np.random.default_rng(seed)
    ijk2ras=np.array([[-sp,0,0,sp*N[0]/2],[0,-sp,0,sp*N[1]/2],[0,0,sp,-sp*N[2]/2],[0,0,0,1.]]) if flip else np.array([[sp,0,0,-sp*N[0]/2],[0,sp,0,-sp*N[1]/2],[0,0,sp,-sp*N[2]/2],[0,0,0,1.]])
    # tree in RAS (mm): inlet at bottom (s=-30), goes up, bifurcates
    nodes=[np.array([0,0,-32.])]; segs=[]; leaves=[]
    def add(p,q,r0,r1): 
        nodes.append(q); segs.append((p,len(nodes)-1,r0,r1))
        return len(nodes)-1
    def grow(parent,direction,r,depth,length):
        p=nodes[parent]
        L=length*rng.uniform(0.8,1.2)
        q=p+direction*L
        while (abs(q[2])>34 or np.linalg.norm(q[:2])>34) and L>3: L*=0.85; q=p+direction*L
        n=add(parent,q,r,r*0.92)
        if depth==0 or np.linalg.norm(q[:2])>28 or q[2]>28 or L<8:
            leaves.append(n); return
        # bifurcate
        rr=r*0.92
        for sgn in (-1,1):
            ang=np.radians(rng.uniform(25,45))
            ax=np.cross(direction,[1,0,0] if abs(direction[0])<.8 else [0,1,0]); ax/=np.linalg.norm(ax)
            ax2=np.cross(direction,ax)
            phi=rng.uniform(0,2*np.pi)
            perp=np.cos(phi)*ax+np.sin(phi)*ax2
            if sgn==1: perp=-perp0 if False else perp
            nd=np.cos(ang)*direction+sgn*np.sin(ang)*perp
            nd/=np.linalg.norm(nd)
            rch=rr*rng.uniform(0.62,0.8)
            if rch<1.1: leaves.append(n); return
            grow(n,nd,rch,depth-1,length*0.85)
    # main trunk then bifurcations
    n1=add(0,np.array([0,0,-8.]),r0,r0)
    grow(n1,np.array([0,0,1.]),r0,depth0,22)
    nodes=np.array(nodes)
    # volume
    ii,jj,kk=np.meshgrid(np.arange(N[0]),np.arange(N[1]),np.arange(N[2]),indexing='ij')
    ras=np.stack([ii,jj,kk,np.ones_like(ii)],-1).reshape(-1,4)@ijk2ras.T; P=ras[:,:3]
    vol=np.full(P.shape[0],40.); 
    dist_min=np.full(P.shape[0],1e9); inside=np.zeros(P.shape[0],bool)
    vessel_hu=np.zeros(P.shape[0])
    levels={}
    for si,(a,b,ra,rb) in enumerate(segs):
        A=nodes[a];B=nodes[b];ab=B-A;L2=ab@ab
        t=np.clip(((P-A)@ab)/L2,0,1); dd=np.linalg.norm(P-(A+t[:,None]*ab),axis=1)
        rad=ra+(rb-ra)*t
        m=dd<=rad
        hu=rng.uniform(300,450) if si>0 else 400
        levels[si]=hu
        vessel_hu[m]=np.maximum(vessel_hu[m],hu); inside|=m
    vol=np.where(inside,vessel_hu,vol)
    if bone:
        # a vertebra-like slab + rod near the tree: rod parallel to trunk at 7 mm offset (a few voxels gap)
        # rod axes: nearest placements whose clearance to every vessel is >= gap (voxel-scale, "a few voxels")
        dense=[]
        for (a_,b_,ra,rb) in segs:
            for t in np.linspace(0,1,40): dense.append((np.concatenate([nodes[a_]+t*(nodes[b_]-nodes[a_])]),ra+(rb-ra)*t))
        found=[]
        for ang in np.radians([20,200,110,290]):
            for dist in np.arange(6,45,0.5):
                c=np.array([dist*np.cos(ang),dist*np.sin(ang)])
                cl=min(np.hypot(*(p[:2]-c))-r for p,r in dense)-4.5
                if cl>=gap: found.append((c,cl)); break
        for c,cl in found[:2]:
            m=(np.linalg.norm(P[:,:2]-c,axis=1)<4.5)
            vol=np.where(m,bone_hu,vol)
        from scipy.ndimage import distance_transform_edt
        dv=distance_transform_edt(~inside.reshape(N),sampling=sp).reshape(-1)
        m=(P[:,2]>12)&(P[:,2]<17)&(np.abs(P[:,0])<30)&(np.abs(P[:,1]-(-14))<3)&(dv>gap); vol=np.where(m,900,vol)
    vol=vol.reshape(N)
    vol=gaussian_filter(vol,sigma/1.0)
    vol+=rng.normal(0,noise,vol.shape)
    vol=vol.astype(np.float32)
    open(f"{d}/{name}.raw","wb").write(np.ascontiguousarray(vol.transpose(2,1,0)).tobytes())
    seed=(nodes[0]+np.array([0,0,4.0])).tolist()
    has=set(a for a,b,_,_ in segs); outl=[i for i in range(len(nodes)) if i not in has]
    # truth
    has_child={}
    inp=dict(volume=dict(raw=f"{d}/{name}.raw",dtype="float32",dims=list(N),ijkToRAS=ijk2ras.tolist()),seed=seed)
    json.dump(inp,open(f"{d}/{name}.json","w"))
    # truth tree: merge into branches: here each seg a segment
    tree=dict(nodes=nodes.tolist(),segments=[dict(a=a,b=b,radius=(ra+rb)/2,length=float(np.linalg.norm(nodes[b]-nodes[a]))) for a,b,ra,rb in segs],inlet=0,outlets=outl)
    json.dump(dict(tree=tree,segs=[(a,b,ra,rb) for a,b,ra,rb in segs],sp=sp),open(f"{d}/{name}_truth.json","w"))
    print(name,"segs",len(segs),"outlets",len(outl))
if __name__=="__main__":
    make(int(sys.argv[1]),sys.argv[2],**eval(sys.argv[3]) if len(sys.argv)>3 else {})
