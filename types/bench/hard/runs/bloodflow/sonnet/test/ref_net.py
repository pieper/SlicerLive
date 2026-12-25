# Independent reference: random tree, steady exact via scipy sparse, pulsatile via solve_ivp.
import json, sys, numpy as np
from scipy.integrate import solve_ivp
rng = np.random.default_rng(int(sys.argv[2]) if len(sys.argv)>2 else 1)
def make_tree(nseg):
    nodes=[[0,0,0]]; segs=[]; leaves=[0]
    while len(segs)<nseg:
        p = leaves.pop(rng.integers(len(leaves)))
        for _ in range(rng.integers(1,3)):
            nodes.append(list(rng.normal(size=3))); q=len(nodes)-1
            segs.append(dict(a=p,b=q,radius=float(rng.uniform(0.8,4)),length=float(rng.uniform(5,40)))); leaves.append(q)
    has=set(s['a'] for s in segs)
    outlets=[i for i in range(len(nodes)) if i not in has]
    return dict(nodes=nodes,segments=segs,inlet=0,outlets=outlets)
def seg_g(tree,mu,mod=None):
    g=[]
    for i,s in enumerate(tree['segments']):
        R=8*mu*s['length']/(np.pi*s['radius']**4)
        if mod and i in mod: R+=mod[i]
        g.append(1/R)
    return np.array(g)
def solve_net(tree,g,Q,outs,Rp_pc):
    # outs: list of (node, Rp) with Pc source values
    n=len(tree['nodes']); A=np.zeros((n,n)); b=np.zeros(n)
    for s,gi in zip(tree['segments'],g):
        a,c=s['a'],s['b']; A[a,a]+=gi;A[c,c]+=gi;A[a,c]-=gi;A[c,a]-=gi
    b[tree['inlet']]+=Q
    for (nd,R),Pc in zip(outs,Rp_pc):
        A[nd,nd]+=1/R; b[nd]+=Pc/R
    return np.linalg.solve(A,b)
if sys.argv[1]=='steady':
    tree=make_tree(int(sys.argv[3]) if len(sys.argv)>3 else 200); mu=0.0035; Q=5000.
    outs=[dict(node=o,resistance=float(rng.uniform(1e-3,1e-1))*(1 if rng.random()>0.2 else 0.0),pressure=float(rng.uniform(0,1000))) for o in tree['outlets']]
    inp=dict(tree=tree,viscosity=mu,inflow=Q,outlets=outs)
    json.dump(inp,open(sys.argv[4],'w'))
    # reference: use tiny R for zero case
    n=len(tree['nodes']); g=seg_g(tree,mu); A=np.zeros((n,n)); b=np.zeros(n)
    for s,gi in zip(tree['segments'],g):
        a,c=s['a'],s['b']; A[a,a]+=gi;A[c,c]+=gi;A[a,c]-=gi;A[c,a]-=gi
    b[0]+=Q
    for o in outs:
        gg=1/max(o['resistance'],1e-7); A[o['node'],o['node']]+=gg; b[o['node']]+=gg*o['pressure']
    P=np.linalg.solve(A,b); flow=[gi*(P[s['a']]-P[s['b']]) for s,gi in zip(tree['segments'],g)]
    json.dump(dict(pressure=P.tolist(),flow=flow),open(sys.argv[5],'w'))
elif sys.argv[1]=='puls':
    tree=make_tree(int(sys.argv[3])); mu=0.0035; T=0.8; m=32; K=len(tree['outlets'])
    t=np.arange(m)/m*T; Q=(np.maximum(0,np.sin(2*np.pi*t/T*1.0))**2*30000+3000)
    outs=[dict(node=o,Rp=float(rng.uniform(1e-3,5e-2)) if rng.random()>0.2 else 0.0,C=float(rng.uniform(5,40)),Rd=float(rng.uniform(.05,.4)),pressure=float(rng.uniform(0,500))) for o in tree['outlets']]
    sc=[dict(name='rest'),dict(name='ex',inflowScale=2,heartRateScale=1.6,distalResistanceScale=.6),
        dict(name='sten',stenoses=[dict(segment=0,lengthFraction=.3,diameterReduction=.6),dict(segment=3,lengthFraction=.5,diameterReduction=.4)],heartRateScale=.8)]
    inp=dict(tree=tree,viscosity=mu,period=T,inflow=Q.tolist(),outlets=outs,samples=50,scenarios=sc)
    json.dump(inp,open(sys.argv[4],'w'))
    def run(sc):
        iS=sc.get('inflowScale',1);hr=sc.get('heartRateScale',1);rd=sc.get('distalResistanceScale',1);Tp=T/hr
        mod={}
        for st in sc.get('stenoses',[]):
            s=tree['segments'][st['segment']]
            f=st['lengthFraction'];d=st['diameterReduction']
            mod[st['segment']]=mod.get(st['segment'],0)+8*mu*s['length']*f/np.pi*((s['radius']*(1-d))**-4-s['radius']**-4)
        g=seg_g(tree,mu,mod)
        def Qf(tt):
            u=(tt%Tp)/Tp*m; j=int(u)%m; f=u-int(u); return iS*(Q[j]*(1-f)+Q[(j+1)%m]*f)
        def rhs(tt,x):
            P=solve_net_cached(Qf(tt),x)
            return dx(P,x)
        nodes=[(o['node'],o['Rp'] if o['Rp']>0 else 1e-9) for o in outs]
        def solve_net_cached(q,x): return solve_net(tree,g,q,nodes,x)
        def dx(P,x):
            return [ ((P[o['node']]-x[k])/(o['Rp'] if o['Rp']>0 else 1e-9) - (x[k]-o['pressure'])/(o['Rd']*rd))/o['C'] for k,o in enumerate(outs)]
        x=np.array([o['pressure'] for o in outs])
        for cyc in range(40):
            s=solve_ivp(rhs,[0,Tp],x,method='LSODA',rtol=1e-9,atol=1e-9,t_eval=np.linspace(0,Tp,401)[:-1] if cyc==39 else None, max_step=Tp/200)
            xn=s.y[:,-1] if cyc<39 else None
            if cyc<39:
                if np.max(np.abs(xn-x))<1e-8*np.max(np.abs(x)): x=xn; break
                x=xn
        # final cycle dense
        s=solve_ivp(rhs,[0,Tp],x,method='LSODA',rtol=1e-9,atol=1e-9,t_eval=np.linspace(0,Tp,401)[:-1],max_step=Tp/200)
        Pin=[];qo=[]
        for tt,col in zip(s.t,s.y.T):
            P=solve_net_cached(Qf(tt),col); Pin.append(P[0]); qo.append([(P[o['node']]-col[k])/(o['Rp'] if o['Rp']>0 else 1e-9) for k,o in enumerate(outs)])
        return np.array(Pin),np.array(qo),s.t
    res=[]
    for s in sc:
        Pin,qo,_=run(s)
        res.append(dict(name=s['name'],meanInletPressure=Pin.mean(),systolicInletPressure=Pin.max(),diastolicInletPressure=Pin.min(),meanOutletFlow=qo.mean(0).tolist()))
    json.dump(dict(scenarios=res),open(sys.argv[5],'w'))
