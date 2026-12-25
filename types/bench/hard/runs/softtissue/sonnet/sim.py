"""Corotational linear-elastic tet FEM in NVIDIA Warp. Implicit (linearly-implicit backward Euler) with
matrix-free Jacobi-preconditioned CG. Same algorithm as run.ts (WebGPU)."""
import sys, json, math, time
import numpy as np
import warp as wp
wp.config.quiet = True
wp.init()
DEV = "cpu"
F32 = np.float32

# ---------------------------------------------------------------- mesh
def orient_fix(X, T):
    D = np.stack([X[T[:, 1]] - X[T[:, 0]], X[T[:, 2]] - X[T[:, 0]], X[T[:, 3]] - X[T[:, 0]]], axis=2)
    neg = np.linalg.det(D) < 0
    T = T.copy()
    T[neg, 1], T[neg, 2] = T[neg, 2].copy(), T[neg, 1].copy()
    return T

PERMS = [(0, 1, 2), (0, 2, 1), (1, 0, 2), (1, 2, 0), (2, 0, 1), (2, 1, 0)]

def kuhn(corner_ids):
    """corner_ids(di,dj,dk)->array of node ids for the cells; returns (ncell*6,4)"""
    out = []
    for p in PERMS:
        d = [0, 0, 0]
        v0 = corner_ids(0, 0, 0)
        d[p[0]] = 1; v1 = corner_ids(*d)
        d[p[1]] = 1; v2 = corner_ids(*d)
        d[p[2]] = 1; v3 = corner_ids(*d)
        out.append(np.stack([v0, v1, v2, v3], axis=1))
    return np.concatenate(out, axis=0)

def grid_mesh(size, cells):
    nx, ny, nz = cells
    I, J, K = np.meshgrid(np.arange(nx + 1), np.arange(ny + 1), np.arange(nz + 1), indexing="ij")
    X = np.stack([I * size[0] / nx, J * size[1] / ny, K * size[2] / nz], axis=-1)
    # index i + (nx+1)*(j+(ny+1)*k): i fastest
    X = np.transpose(X, (2, 1, 0, 3)).reshape(-1, 3).astype(np.float64)
    ci, cj, ck = np.meshgrid(np.arange(nx), np.arange(ny), np.arange(nz), indexing="ij")
    ci, cj, ck = ci.ravel(), cj.ravel(), ck.ravel()
    nid = lambda di, dj, dk: (ci + di) + (nx + 1) * ((cj + dj) + (ny + 1) * (ck + dk))
    T = kuhn(nid)
    return X, orient_fix(X, T)

def label_mesh(dims, spacing, lab):
    ni, nj, nk = dims
    L = lab.reshape(nk, nj, ni)
    k, j, i = np.nonzero(L == 1)
    # corner grid
    cid = lambda di, dj, dk: (i + di) + (ni + 1) * ((j + dj) + (nj + 1) * (k + dk))
    T = kuhn(cid)
    used, inv = np.unique(T.ravel(), return_inverse=True)
    T = inv.reshape(-1, 4)
    gi = used % (ni + 1); gj = (used // (ni + 1)) % (nj + 1); gk = used // ((ni + 1) * (nj + 1))
    X = np.stack([gi * spacing[0], gj * spacing[1], gk * spacing[2]], axis=1).astype(np.float64)
    return X, orient_fix(X, T)

def geometry(X, T, rho):
    D = np.stack([X[T[:, 1]] - X[T[:, 0]], X[T[:, 2]] - X[T[:, 0]], X[T[:, 3]] - X[T[:, 0]]], axis=2)
    vol = np.abs(np.linalg.det(D)) / 6.0
    inv = np.linalg.inv(D)
    g = np.zeros((len(T), 4, 3))
    g[:, 1:, :] = inv
    g[:, 0, :] = -inv.sum(axis=1)
    mass = np.zeros(len(X))
    for a in range(4):
        np.add.at(mass, T[:, a], rho * vol / 4.0)
    return g, vol, mass

def beam_cells(size, gax, nsub, max_tets):
    """nsub cells through the thickness along the gravity axis; transverse width 2..6 cells."""
    L, t, o = size[0], size[gax], size[3 - gax]
    ds = t / nsub
    while True:
        nL = max(2, int(round(L / ds))); nt_ = max(2, int(round(t / ds))); no = min(6, max(2, int(round(o / ds))))
        nL += nL % 2; nt_ += nt_ % 2; no += no % 2
        c = [nL, 0, 0]; c[gax] = nt_; c[3 - gax] = no
        if c[0] * c[1] * c[2] * 6 <= max_tets: return c
        ds *= 1.08

# ---------------------------------------------------------------- kernels
@wp.func
def polar(F: wp.mat33):
    R = F
    for it in range(30):
        Rn = 0.5 * (R + wp.transpose(wp.inverse(R)))
        d = float(0.0)
        for a in range(3):
            for b in range(3):
                d += wp.abs(Rn[a, b] - R[a, b])
        R = Rn
        if d < 1.0e-6:
            break
    return R

@wp.kernel
def k_rot(x: wp.array(dtype=wp.vec3), tets: wp.array(dtype=wp.int32), g: wp.array(dtype=wp.vec3), R: wp.array(dtype=wp.mat33)):
    t = wp.tid()
    F = wp.mat33(0.0)
    for a in range(4):
        F += wp.outer(x[tets[4 * t + a]], g[4 * t + a])
    R[t] = polar(F)

@wp.kernel
def k_elem(inp: wp.array(dtype=wp.vec3), tets: wp.array(dtype=wp.int32), g: wp.array(dtype=wp.vec3), vol: wp.array(dtype=float),
           R: wp.array(dtype=wp.mat33), mode: int, lam: float, mu: float, acc: wp.array(dtype=wp.vec3)):
    t = wp.tid()
    Rm = R[t]
    if mode == 2:
        for a in range(4):
            ga = g[4 * t + a]
            rg = Rm * ga
            c = vol[t] * ((lam + mu) * wp.cw_mul(rg, rg) + mu * wp.dot(ga, ga) * wp.vec3(1.0, 1.0, 1.0))
            wp.atomic_add(acc, tets[4 * t + a], c)
    else:
        F = wp.mat33(0.0)
        for a in range(4):
            F += wp.outer(inp[tets[4 * t + a]], g[4 * t + a])
        S = wp.transpose(Rm) * F
        eps = 0.5 * (S + wp.transpose(S))
        sign = float(1.0)
        if mode == 0:
            eps = eps - wp.identity(3, float)
            sign = -1.0
        tr = eps[0, 0] + eps[1, 1] + eps[2, 2]
        sig = (lam * tr) * wp.identity(3, float) + (2.0 * mu) * eps
        for a in range(4):
            c = (sign * vol[t]) * (Rm * (sig * g[4 * t + a]))
            wp.atomic_add(acc, tets[4 * t + a], c)

@wp.kernel
def k_gather(acc: wp.array(dtype=wp.vec3), mass: wp.array(dtype=float), mask: wp.array(dtype=wp.vec3), inp: wp.array(dtype=wp.vec3),
             pa: float, pb: float, maskon: int, out: wp.array(dtype=wp.vec3)):
    i = wp.tid()
    y = pa * mass[i] * inp[i] + pb * acc[i]
    if maskon != 0:
        y = wp.cw_mul(mask[i], y)
    out[i] = y

@wp.kernel
def k_rhs(fint: wp.array(dtype=wp.vec3), kv: wp.array(dtype=wp.vec3), v: wp.array(dtype=wp.vec3), mass: wp.array(dtype=float),
          mask: wp.array(dtype=wp.vec3), grav: wp.vec3, kf: float, kk: float, kc: float, b: wp.array(dtype=wp.vec3)):
    i = wp.tid()
    y = kf * (fint[i] + mass[i] * grav) - kk * kv[i] - kc * mass[i] * v[i]
    b[i] = wp.cw_mul(mask[i], y)

@wp.kernel
def k_cginit(b: wp.array(dtype=wp.vec3), diag: wp.array(dtype=wp.vec3), mask: wp.array(dtype=wp.vec3),
             sol: wp.array(dtype=wp.vec3), r: wp.array(dtype=wp.vec3), z: wp.array(dtype=wp.vec3), p: wp.array(dtype=wp.vec3), s: wp.array(dtype=wp.float64)):
    i = wp.tid()
    sol[i] = wp.vec3(0.0, 0.0, 0.0)
    r[i] = b[i]
    d = diag[i]
    zz = wp.vec3(0.0, 0.0, 0.0)
    if d[0] > 0.0:
        zz[0] = b[i][0] / d[0]
    if d[1] > 0.0:
        zz[1] = b[i][1] / d[1]
    if d[2] > 0.0:
        zz[2] = b[i][2] / d[2]
    zz = wp.cw_mul(mask[i], zz)
    z[i] = zz
    p[i] = zz
    wp.atomic_add(s, 0, wp.float64(wp.dot(b[i], zz)))

@wp.kernel
def k_dot(a: wp.array(dtype=wp.vec3), b: wp.array(dtype=wp.vec3), s: wp.array(dtype=wp.float64), slot: int):
    i = wp.tid()
    wp.atomic_add(s, slot, wp.float64(wp.dot(a[i], b[i])))

@wp.kernel
def k_upd1(sol: wp.array(dtype=wp.vec3), r: wp.array(dtype=wp.vec3), z: wp.array(dtype=wp.vec3), p: wp.array(dtype=wp.vec3), ap: wp.array(dtype=wp.vec3),
           diag: wp.array(dtype=wp.vec3), mask: wp.array(dtype=wp.vec3), alpha: float, s: wp.array(dtype=wp.float64), slot: int):
    i = wp.tid()
    sol[i] = sol[i] + alpha * p[i]
    rr = r[i] - alpha * ap[i]
    r[i] = rr
    d = diag[i]
    zz = wp.vec3(0.0, 0.0, 0.0)
    if d[0] > 0.0:
        zz[0] = rr[0] / d[0]
    if d[1] > 0.0:
        zz[1] = rr[1] / d[1]
    if d[2] > 0.0:
        zz[2] = rr[2] / d[2]
    zz = wp.cw_mul(mask[i], zz)
    z[i] = zz
    wp.atomic_add(s, slot, wp.float64(wp.dot(rr, zz)))

@wp.kernel
def k_upd2(z: wp.array(dtype=wp.vec3), p: wp.array(dtype=wp.vec3), beta: float):
    i = wp.tid()
    p[i] = z[i] + beta * p[i]

@wp.kernel
def k_integ(x: wp.array(dtype=wp.vec3), v: wp.array(dtype=wp.vec3), dv: wp.array(dtype=wp.vec3), mask: wp.array(dtype=wp.vec3),
            dt: float, ground: int, gz: float):
    i = wp.tid()
    vv = wp.cw_mul(mask[i], v[i] + dv[i])
    xx = x[i] + dt * vv
    if ground != 0:
        if xx[2] < gz:
            xx[2] = gz
            if vv[2] < 0.0:
                vv[2] = 0.0
    x[i] = xx
    v[i] = vv

@wp.kernel
def k_expl(x: wp.array(dtype=wp.vec3), v: wp.array(dtype=wp.vec3), fint: wp.array(dtype=wp.vec3), mass: wp.array(dtype=float),
           mask: wp.array(dtype=wp.vec3), dt: float):
    i = wp.tid()
    vv = wp.cw_mul(mask[i], v[i] + (dt / mass[i]) * fint[i])
    v[i] = vv
    x[i] = x[i] + dt * vv

@wp.kernel
def k_contact(x: wp.array(dtype=wp.vec3), v: wp.array(dtype=wp.vec3), base: wp.array(dtype=wp.vec3), eff: wp.array(dtype=wp.vec3),
              dt: float, gz: float, g_z: float, ground: float):
    i = wp.tid()
    m = base[i]
    pred = x[i][2] + dt * (v[i][2] + dt * g_z)
    if pred < ground:
        m = wp.vec3(m[0], m[1], 0.0)
    eff[i] = m

@wp.kernel
def k_addx(x: wp.array(dtype=wp.vec3), d: wp.array(dtype=wp.vec3)):
    i = wp.tid()
    x[i] = x[i] + d[i]

# ---------------------------------------------------------------- solver
class Sim:
    def __init__(self, X, T, E, nu, rho, mask):
        self.n, self.nt = len(X), len(T)
        g, vol, mass = geometry(X, T, rho)
        self.X0 = X
        self.lam = float(E * nu / ((1 + nu) * (1 - 2 * nu)))
        self.mu = float(E / (2 * (1 + nu)))
        A = lambda a, dt: wp.array(a, dtype=dt, device=DEV)
        self.tets = A(T.astype(np.int32).ravel(), wp.int32)
        self.g = A(g.reshape(-1, 3).astype(F32), wp.vec3)
        self.vol = A(vol.astype(F32), float)
        self.mass = A(mass.astype(F32), float)
        self.mask = A(mask.astype(F32), wp.vec3)
        self.x = A(X.astype(F32), wp.vec3)
        z3 = lambda n: wp.zeros(n, dtype=wp.vec3, device=DEV)
        self.v = z3(self.n)
        self.R = wp.zeros(self.nt, dtype=wp.mat33, device=DEV)
        self.acc = z3(self.n)
        self.fint, self.kv, self.b, self.diag, self.sol, self.r, self.z, self.p, self.ap = [z3(self.n) for _ in range(9)]
        self.ones = A(np.ones((self.n, 3), F32), wp.vec3)
        self.s = wp.zeros(8, dtype=wp.float64, device=DEV)
        self.volnp = vol
        self.rho = rho

    def _launch(self, k, dim, inputs):
        wp.launch(k, dim=dim, inputs=inputs, device=DEV)

    def rot(self):
        self._launch(k_rot, self.nt, [self.x, self.tets, self.g, self.R])

    def elem_sum(self, inp, mode, pa, pb, maskon, out, inpg=None):
        self.acc.zero_()
        self._launch(k_elem, self.nt, [inp, self.tets, self.g, self.vol, self.R, mode, self.lam, self.mu, self.acc])
        self._launch(k_gather, self.n, [self.acc, self.mass, self.mask, inpg if inpg is not None else inp, pa, pb, maskon, out])

    def dot(self, a, b, slot):
        self.s.zero_() if False else None
        self._launch(k_dot, self.n, [a, b, self.s, slot])

    def cg(self, pa, pb, tol=1e-5, maxit=6000):
        """solve (pa*M + pb*K) sol = b with Jacobi preconditioner. b and diag prepared."""
        self.s.zero_()
        self._launch(k_cginit, self.n, [self.b, self.diag, self.mask, self.sol, self.r, self.z, self.p, self.s])
        rz = rz0 = float(self.s.numpy()[0])
        it = 0
        if rz0 <= 0: return 0
        while it < maxit and rz > tol * tol * rz0:
            self.elem_sum(self.p, 1, pa, pb, 1, self.ap)
            self.s.zero_()
            self.dot(self.p, self.ap, 1)
            pAp = float(self.s.numpy()[1])
            if pAp <= 0: break
            alpha = rz / pAp
            self._launch(k_upd1, self.n, [self.sol, self.r, self.z, self.p, self.ap, self.diag, self.mask, alpha, self.s, 2])
            rzn = float(self.s.numpy()[2])
            beta = rzn / rz
            self._launch(k_upd2, self.n, [self.z, self.p, beta])
            rz = rzn
            it += 1
        return it

    def make_diag(self, pa, pb):
        # diag = pa*M + pb*diag(K)
        self.rot()
        self.acc.zero_()
        self._launch(k_elem, self.nt, [self.x, self.tets, self.g, self.vol, self.R, 2, self.lam, self.mu, self.acc])
        self._launch(k_gather, self.n, [self.acc, self.mass, self.mask, self.ones, pa, pb, 0, self.diag])

    def static_newton(self, grav, iters=2, tol=1e-6):
        gv = wp.vec3(*[float(c) for c in grav])
        total = 0
        for _ in range(iters):
            self.rot()
            self.elem_sum(self.x, 0, 0.0, 1.0, 0, self.fint)
            self._launch(k_rhs, self.n, [self.fint, self.kv, self.v, self.mass, self.mask, gv, 1.0, 0.0, 0.0, self.b])
            self.make_diag(0.0, 1.0)
            total += self.cg(0.0, 1.0, tol=tol)
            self._launch(k_addx, self.n, [self.x, self.sol])
        return total

    def step(self, dt, damping, grav, ground=None, tol=1e-5):
        gv = wp.vec3(*[float(c) for c in grav])
        if ground is not None:
            if not hasattr(self, "mask_base"):
                self.mask_base = self.mask
                self.mask_eff = wp.zeros(self.n, dtype=wp.vec3, device=DEV)
            self._launch(k_contact, self.n, [self.x, self.v, self.mask_base, self.mask_eff, dt, 0.0, float(grav[2]), float(ground)])
            self.mask = self.mask_eff
        self.rot()
        self.elem_sum(self.x, 0, 0.0, 1.0, 0, self.fint)
        self.elem_sum(self.v, 1, 0.0, 1.0, 0, self.kv)
        self._launch(k_rhs, self.n, [self.fint, self.kv, self.v, self.mass, self.mask, gv, dt, dt * dt, dt * damping, self.b])
        pa = 1.0 + dt * damping
        pb = dt * dt
        self.make_diag(pa, pb)
        it = self.cg(pa, pb, tol=tol)
        self._launch(k_integ, self.n, [self.x, self.v, self.sol, self.mask, dt, 0 if ground is None else 1, 0.0 if ground is None else float(ground)])
        return it

    def explicit_dt(self, safety=0.35):
        g = self.g.numpy().reshape(-1, 4, 3)
        alt = 1.0 / np.linalg.norm(g, axis=2).max()
        cp = math.sqrt((self.lam + 2 * self.mu) / self.rho)
        return safety * alt / cp

    def explicit_step(self, dt, do_rot):
        if do_rot: self.rot()
        self.acc.zero_()
        self._launch(k_elem, self.nt, [self.x, self.tets, self.g, self.vol, self.R, 0, self.lam, self.mu, self.acc])
        self._launch(k_expl, self.n, [self.x, self.v, self.acc, self.mass, self.mask, dt])

    def pos(self):
        return self.x.numpy().astype(np.float64)

# ---------------------------------------------------------------- verbs
def beam_axes(size, gravity):
    gv = np.array(gravity, float)
    ax = 2 if abs(gv[2]) >= abs(gv[1]) else 1
    return ax, size[ax], size[3 - ax]  # gravity axis, thickness t, width b

def fixed_mask(X, size, cells):
    mask = np.ones((len(X), 3), F32)
    mask[X[:, 0] < 1e-9 * size[0]] = 0
    return mask

def theory(size, E, rho, gravity):
    L = size[0]
    ax, t, bw = beam_axes(size, gravity)
    A = size[1] * size[2]
    I = bw * t ** 3 / 12.0
    return A, I

def make_beam(size, E, nu, rho, gax=2, nsub=10, max_tets=130000):
    cells = beam_cells(size, gax, nsub, max_tets)
    X, T = grid_mesh(size, cells)
    mask = fixed_mask(X, size, cells)
    return Sim(X, T, E, nu, rho, mask), X, cells

def tip_nodes(X, size):
    return np.nonzero(X[:, 0] > size[0] * (1 - 1e-9))[0]

def do_static(d):
    gax = beam_axes(d["size"], d["gravity"])[0]
    sim, X, cells = make_beam(d["size"], d["E"], d["nu"], d["density"], gax)
    g = np.array(d["gravity"], float)
    sim.static_newton(g)
    u = sim.pos() - X
    tip = u[tip_nodes(X, d["size"])].mean(axis=0)
    gh = g / np.linalg.norm(g)
    return {"tipDeflection": float(tip @ gh)}, sim, X

def do_modal(d):
    size, E, nu, rho = d["size"], d["E"], d["nu"], d["density"]
    L = size[0]
    A, I = theory(size, E, rho, d["gravity"])
    f_est = (1.875 ** 2 / (2 * math.pi)) * math.sqrt(E * I / (rho * A * L ** 4))
    g = np.array(d["gravity"], float)
    if np.linalg.norm(g) == 0: g = np.array([0, 0, -9.81])
    gh = g / np.linalg.norm(g)
    gax = beam_axes(size, d["gravity"])[0]
    sim, X, cells = make_beam(size, E, nu, rho, gax, nsub=8, max_tets=36000)
    sim.static_newton(g, iters=1)
    u0 = sim.pos() - X
    tipi = tip_nodes(X, size)
    m0 = X[tipi].mean(axis=0)
    tip0 = float(u0[tipi].mean(axis=0) @ gh)
    scale = 0.01 * L / max(abs(tip0), 1e-30)
    xinit = (X + scale * u0).astype(F32)
    dt = sim.explicit_dt()
    f = f_est
    for attempt in range(3):
        sim.x.assign(xinit)
        sim.v.zero_()
        ytip = lambda: float((sim.x.numpy()[tipi].astype(np.float64).mean(axis=0) - m0) @ gh)
        yprev = ytip(); tprev = 0.0
        cross = []
        maxsteps = int(4.5 / f_est / dt)
        ok = True
        for s in range(maxsteps):
            sim.explicit_step(dt, s % 8 == 0)
            if s % 4 == 3:
                y = ytip(); tn = tprev + 4 * dt
                if not math.isfinite(y) or abs(y) > 50 * abs(tip0 * scale) + 1e-9:
                    ok = False; break
                if (yprev > 0 >= y) or (yprev < 0 <= y):
                    cross.append(tprev + 4 * dt * yprev / (yprev - y))
                yprev = y; tprev = tn
                if len(cross) >= 6: break
        if not ok:
            dt *= 0.5; continue
        if len(cross) >= 3:
            f = 1.0 / (2 * (cross[-1] - cross[0]) / (len(cross) - 1))
        break
    return {"frequencyHz": float(f)}, {"fest": f_est, "cells": cells}

def do_stretch(d):
    size, E, nu, strain = d["size"], d["E"], d["nu"], d["strain"]
    L, w, h = size
    cells = [max(2, 6), 4, 4]
    X, T = grid_mesh(size, cells)
    mask = np.ones((len(X), 3), F32)
    xface0 = X[:, 0] < 1e-9 * L
    xfaceL = X[:, 0] > L * (1 - 1e-9)
    mask[xface0 | xfaceL, 0] = 0
    cen = np.nonzero(xface0 & (np.abs(X[:, 1] - w / 2) < 1e-9 * w) & (np.abs(X[:, 2] - h / 2) < 1e-9 * h))[0]
    mask[cen, 1:] = 0
    r2 = np.nonzero(xface0 & (np.abs(X[:, 1] - w / 2) < 1e-9 * w) & (X[:, 2] < 1e-9 * h))[0]
    mask[r2, 1] = 0
    sim = Sim(X, T, E, nu, 1.0, mask)
    xi = X.copy(); xi[xfaceL, 0] = L * (1 + strain)
    sim.x.assign(xi.astype(F32))
    sim.static_newton((0, 0, 0), iters=2, tol=1e-7)
    # reaction
    sim.rot(); sim.elem_sum(sim.x, 0, 0.0, 1.0, 0, sim.fint)
    f = sim.fint.numpy().astype(np.float64)
    reac = -f[xfaceL, 0].sum()
    P = sim.pos()
    lat = ((P[:, 1].max() - P[:, 1].min()) / w - 1 + (P[:, 2].max() - P[:, 2].min()) / h - 1) / 2
    return {"lateralStrain": float(lat), "axialStress": float(reac / (w * h))}

def do_dynamic(d):
    cells = d["cells"]
    X, T = grid_mesh(d["size"], cells)
    mask = fixed_mask(X, d["size"], cells)
    sim = Sim(X, T, d["E"], d["nu"], d["density"], mask)
    t0 = time.time()
    its = 0
    for s in range(int(d["steps"])):
        its += sim.step(float(d["dt"]), float(d["damping"]), d["gravity"], tol=1e-6)
    el = time.time() - t0
    print(f"dynamic: {len(X)} nodes {len(T)} tets {d['steps']} steps in {el:.2f}s = {d['steps']/max(el,1e-9):.1f} steps/s, avg CG {its/max(1,d['steps']):.1f}")
    return {"positions": sim.pos().ravel().tolist()}

def do_label(d):
    dims, sp = d["dims"], d["spacing"]
    lab = np.fromfile(d["labels"], dtype=np.uint8)
    X, T = label_mesh(dims, sp, lab)
    mask = np.ones((len(X), 3), F32)
    sim = Sim(X, T, d["E"], d["nu"], d["density"], mask)
    v0 = float(sim.volnp.sum())
    t0 = time.time()
    gz = float(d["groundZ"])
    # impact substeps: keep (impact speed * dt) below ~0.3 of the smallest element altitude
    H = max(0.0, float(X[:, 2].min()) - gz)
    vimp = math.sqrt(2 * abs(d["gravity"][2]) * H)
    alt = 1.0 / np.linalg.norm(sim.g.numpy().reshape(-1, 4, 3), axis=2).max()
    nsub = int(min(16, max(1, math.ceil(float(d["dt"]) * vimp / (0.3 * alt)))))
    for s in range(int(d["steps"]) * nsub):
        sim.step(float(d["dt"]) / nsub, float(d["damping"]), d["gravity"], ground=gz, tol=1e-5)
    el = time.time() - t0
    print(f"label: {len(X)} nodes {len(T)} tets {d['steps']} steps in {el:.2f}s = {d['steps']/max(el,1e-9):.1f} steps/s")
    P = sim.pos()
    D = np.stack([P[T[:, 1]] - P[T[:, 0]], P[T[:, 2]] - P[T[:, 0]], P[T[:, 3]] - P[T[:, 0]]], axis=2)
    v1 = float((np.linalg.det(D) / 6.0).sum())
    return {"volume0": v0, "volume1": v1, "minZ": float(P[:, 2].min()), "centroid": P.mean(axis=0).tolist(),
            "nodes": int(len(X)), "tets": int(len(T))}

def main():
    verb, fin, fout = sys.argv[1:4]
    d = json.load(open(fin))
    if verb == "static": out = do_static(d)[0]
    elif verb == "modal": out = do_modal(d)[0]
    elif verb == "stretch": out = do_stretch(d)
    elif verb == "dynamic": out = do_dynamic(d)
    elif verb == "label": out = do_label(d)
    else: raise SystemExit("unknown verb " + verb)
    json.dump(out, open(fout, "w"))
    print(verb, {k: v for k, v in out.items() if k != "positions"})

if __name__ == "__main__":
    main()
