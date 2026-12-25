# Soft-tissue FE solver in NVIDIA Warp (reference implementation for the softtissue task).
#   python sim.py <static|modal|stretch|dynamic|label> <in.json> <out.json>
#
# Model: TET10 (quadratic tetrahedra, 4-point Gauss), Bonet/Wood neo-Hookean energy
# Psi = mu/2 (I_C - 3) - mu ln J + lam/2 (ln J)^2, first Piola P = mu (F - F^-T) + lam ln(J) F^-T
# (stress-free at F = I, linearises to Hooke's law).
# Mesh: Kuhn 6-tet split of each voxel cell, same connectivity rule in run.ts.
# Time integration: explicit symplectic Euler with mass-proportional damping, substepped to a
# stable dt. Statics = dynamic relaxation with kinetic damping until the displacement stops
# changing. Modal = free vibration from a small cubic end-load shape, period from upward
# zero crossings of the tip.
import sys, os, json, math
import numpy as np
import warp as wp

wp.config.quiet = True
wp.init()
DEV = "cpu"

PERMS = [((1, 0, 0), (1, 1, 0)), ((1, 0, 0), (1, 0, 1)), ((0, 1, 0), (1, 1, 0)),
         ((0, 1, 0), (0, 1, 1)), ((0, 0, 1), (1, 0, 1)), ((0, 0, 1), (0, 1, 1))]
MID = [(0, 1), (1, 2), (0, 2), (0, 3), (1, 3), (2, 3)]
SAFETY = 0.1
ELEM_PER_H = 2.0


# ---------------------------------------------------------------- mesh (topology, host side)
def build_mesh(nx, ny, nz, dx, dy, dz, active=None):
    """Kuhn-split voxel cells -> TET10. Vertex grid index i + (nx+1)*(j+(ny+1)*k).
    active: flat bool over cells (i + nx*(j+ny*k)) or None for all cells.
    Returns pos (N,3) rest positions, conn (E,10) node ids, grid_of_vertex (nv,), node_of_grid (nvg,)."""
    nvg = (nx + 1) * (ny + 1) * (nz + 1)

    def vidx(i, j, k):
        return i + (nx + 1) * (j + (ny + 1) * k)

    used = np.zeros(nvg, bool)
    tets = []
    for k in range(nz):
        for j in range(ny):
            for i in range(nx):
                if active is not None and not active[i + nx * (j + ny * k)]:
                    continue
                for a, b in PERMS:
                    g = [vidx(i, j, k), vidx(i + a[0], j + a[1], k + a[2]),
                         vidx(i + b[0], j + b[1], k + b[2]), vidx(i + 1, j + 1, k + 1)]
                    tets.append(g)
    for g in tets:
        for v in g:
            used[v] = True
    grid_of_vertex = np.nonzero(used)[0]
    node_of_grid = -np.ones(nvg, np.int64)
    node_of_grid[grid_of_vertex] = np.arange(len(grid_of_vertex))
    nv = len(grid_of_vertex)
    gi = np.arange(nvg)
    gx = gi % (nx + 1); gy = (gi // (nx + 1)) % (ny + 1); gz = gi // ((nx + 1) * (ny + 1))
    vpos = np.stack([gx * dx, gy * dy, gz * dz], 1).astype(np.float64)[grid_of_vertex]

    mid_id = {}
    pos_list = [p for p in vpos]
    conn = []
    for g in tets:
        c = [int(node_of_grid[v]) for v in g]
        p = [vpos[x] for x in c]
        det = np.linalg.det(np.array([p[1] - p[0], p[2] - p[0], p[3] - p[0]]).T)
        if det < 0:
            c[2], c[3] = c[3], c[2]
        row = list(c)
        for (a, b) in MID:
            key = (min(c[a], c[b]), max(c[a], c[b]))
            if key not in mid_id:
                mid_id[key] = len(pos_list)
                pos_list.append(0.5 * (vpos[key[0]] + vpos[key[1]]))
            row.append(mid_id[key])
        conn.append(row)
    return np.array(pos_list, np.float64), np.array(conn, np.int32), grid_of_vertex, node_of_grid, nv


# ---------------------------------------------------------------- kernels
@wp.func
def qlam(q: int) -> wp.vec4:
    a = float(0.5854101966249685)
    b = float(0.1381966011250105)
    l = wp.vec4(b, b, b, b)
    if q == 0:
        l = wp.vec4(a, b, b, b)
    elif q == 1:
        l = wp.vec4(b, a, b, b)
    elif q == 2:
        l = wp.vec4(b, b, a, b)
    else:
        l = wp.vec4(b, b, b, a)
    return l


@wp.func
def gradn(a: int, l0: float, l1: float, l2: float, l3: float,
          g0: wp.vec3, g1: wp.vec3, g2: wp.vec3, g3: wp.vec3) -> wp.vec3:
    r = wp.vec3(0.0, 0.0, 0.0)
    if a == 0:
        r = (4.0 * l0 - 1.0) * g0
    elif a == 1:
        r = (4.0 * l1 - 1.0) * g1
    elif a == 2:
        r = (4.0 * l2 - 1.0) * g2
    elif a == 3:
        r = (4.0 * l3 - 1.0) * g3
    elif a == 4:
        r = 4.0 * l1 * g0 + 4.0 * l0 * g1
    elif a == 5:
        r = 4.0 * l2 * g1 + 4.0 * l1 * g2
    elif a == 6:
        r = 4.0 * l2 * g0 + 4.0 * l0 * g2
    elif a == 7:
        r = 4.0 * l3 * g0 + 4.0 * l0 * g3
    elif a == 8:
        r = 4.0 * l3 * g1 + 4.0 * l1 * g3
    else:
        r = 4.0 * l3 * g2 + 4.0 * l2 * g3
    return r


@wp.kernel
def k_geom(pos: wp.array(dtype=wp.vec3), conn: wp.array(dtype=wp.int32),
           gl: wp.array(dtype=wp.vec3), vol: wp.array(dtype=float)):
    e = wp.tid()
    X0 = pos[conn[10 * e + 0]]
    X1 = pos[conn[10 * e + 1]]
    X2 = pos[conn[10 * e + 2]]
    X3 = pos[conn[10 * e + 3]]
    e1 = X1 - X0
    e2 = X2 - X0
    e3 = X3 - X0
    D = wp.mat33(e1[0], e2[0], e3[0], e1[1], e2[1], e3[1], e1[2], e2[2], e3[2])
    vol[e] = wp.determinant(D) / 6.0
    Di = wp.inverse(D)
    g1 = wp.vec3(Di[0, 0], Di[0, 1], Di[0, 2])
    g2 = wp.vec3(Di[1, 0], Di[1, 1], Di[1, 2])
    g3 = wp.vec3(Di[2, 0], Di[2, 1], Di[2, 2])
    gl[4 * e + 0] = -(g1 + g2 + g3)
    gl[4 * e + 1] = g1
    gl[4 * e + 2] = g2
    gl[4 * e + 3] = g3


@wp.kernel
def k_mass(adj_start: wp.array(dtype=wp.int32), adj: wp.array(dtype=wp.int32),
           vol: wp.array(dtype=float), rho: float, mass: wp.array(dtype=float)):
    i = wp.tid()
    s = float(0.0)
    for k in range(adj_start[i], adj_start[i + 1]):
        s = s + vol[adj[k] / 10]
    mass[i] = rho * s / 10.0


@wp.kernel
def k_element_forces(pos: wp.array(dtype=wp.vec3), conn: wp.array(dtype=wp.int32),
                     gl: wp.array(dtype=wp.vec3), vol: wp.array(dtype=float),
                     lame_l: float, lame_m: float, H: wp.array(dtype=wp.vec3)):
    e = wp.tid()
    g0 = gl[4 * e + 0]
    g1 = gl[4 * e + 1]
    g2 = gl[4 * e + 2]
    g3 = gl[4 * e + 3]
    V = vol[e]
    for a in range(10):
        H[10 * e + a] = wp.vec3(0.0, 0.0, 0.0)
    for q in range(4):
        l = qlam(q)
        F = wp.mat33(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        for a in range(10):
            Ga = gradn(a, l[0], l[1], l[2], l[3], g0, g1, g2, g3)
            F = F + wp.outer(pos[conn[10 * e + a]], Ga)
        J = wp.determinant(F)
        FiT = wp.transpose(wp.inverse(F))
        P = lame_m * (F - FiT) + (lame_l * wp.log(J)) * FiT
        for a in range(10):
            Ga = gradn(a, l[0], l[1], l[2], l[3], g0, g1, g2, g3)
            H[10 * e + a] = H[10 * e + a] - (0.25 * V) * (P * Ga)


@wp.kernel
def k_element_linear(v: wp.array(dtype=wp.vec3), conn: wp.array(dtype=wp.int32),
                     gl: wp.array(dtype=wp.vec3), vol: wp.array(dtype=float),
                     lame_l: float, lame_m: float, H: wp.array(dtype=wp.vec3)):
    """Infinitesimal-strain stress of a displacement field v: H = -int P(v) grad N (linear stiffness)."""
    e = wp.tid()
    g0 = gl[4 * e + 0]
    g1 = gl[4 * e + 1]
    g2 = gl[4 * e + 2]
    g3 = gl[4 * e + 3]
    V = vol[e]
    for a in range(10):
        H[10 * e + a] = wp.vec3(0.0, 0.0, 0.0)
    for q in range(4):
        l = qlam(q)
        U = wp.mat33(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        for a in range(10):
            Ga = gradn(a, l[0], l[1], l[2], l[3], g0, g1, g2, g3)
            U = U + wp.outer(v[conn[10 * e + a]], Ga)
        eps = 0.5 * (U + wp.transpose(U))
        tr = eps[0, 0] + eps[1, 1] + eps[2, 2]
        P = (2.0 * lame_m) * eps + (lame_l * tr) * wp.identity(3, float)
        for a in range(10):
            Ga = gradn(a, l[0], l[1], l[2], l[3], g0, g1, g2, g3)
            H[10 * e + a] = H[10 * e + a] - (0.25 * V) * (P * Ga)


@wp.kernel
def k_gather(adj_start: wp.array(dtype=wp.int32), adj: wp.array(dtype=wp.int32),
             H: wp.array(dtype=wp.vec3), out: wp.array(dtype=wp.vec3)):
    i = wp.tid()
    f = wp.vec3(0.0, 0.0, 0.0)
    for k in range(adj_start[i], adj_start[i + 1]):
        f = f + H[adj[k]]
    out[i] = f


@wp.kernel
def k_node_forces(adj_start: wp.array(dtype=wp.int32), adj: wp.array(dtype=wp.int32),
                  H: wp.array(dtype=wp.vec3), mass: wp.array(dtype=float),
                  grav: wp.vec3, pos: wp.array(dtype=wp.vec3), ground_z: float,
                  ground_w2: float, ground_on: int, F: wp.array(dtype=wp.vec3)):
    i = wp.tid()
    f = wp.vec3(0.0, 0.0, 0.0)
    for k in range(adj_start[i], adj_start[i + 1]):
        f = f + H[adj[k]]
    m = mass[i]
    f = f + m * grav
    if ground_on == 1:
        z = pos[i][2]
        if z < ground_z:
            f = f + wp.vec3(0.0, 0.0, -m * ground_w2 * (z - ground_z))
    F[i] = f


@wp.kernel
def k_power(F: wp.array(dtype=wp.vec3), vel: wp.array(dtype=wp.vec3), pw: wp.array(dtype=float)):
    i = wp.tid()
    pw[i] = wp.dot(F[i], vel[i])


@wp.kernel
def k_integrate(F: wp.array(dtype=wp.vec3), mass: wp.array(dtype=float),
                vel: wp.array(dtype=wp.vec3), pos: wp.array(dtype=wp.vec3),
                rest: wp.array(dtype=wp.vec3), pinmask: wp.array(dtype=wp.vec3),
                pinval: wp.array(dtype=wp.vec3), dt: float, damp: float, reset: int):
    i = wp.tid()
    v = vel[i]
    if reset == 1:
        v = wp.vec3(0.0, 0.0, 0.0)
    a = F[i] / mass[i] - damp * v
    vn = v + dt * a
    xn = pos[i] + dt * vn
    m = pinmask[i]
    pv = rest[i] + pinval[i]
    vn = wp.cw_mul(wp.vec3(1.0, 1.0, 1.0) - m, vn)
    xn = wp.cw_mul(m, pv) + wp.cw_mul(wp.vec3(1.0, 1.0, 1.0) - m, xn)
    vel[i] = vn
    pos[i] = xn


@wp.kernel
def k_estats(pos: wp.array(dtype=wp.vec3), conn: wp.array(dtype=wp.int32),
             vcur: wp.array(dtype=float), cen: wp.array(dtype=wp.vec3)):
    e = wp.tid()
    X0 = pos[conn[10 * e + 0]]
    X1 = pos[conn[10 * e + 1]]
    X2 = pos[conn[10 * e + 2]]
    X3 = pos[conn[10 * e + 3]]
    e1 = X1 - X0
    e2 = X2 - X0
    e3 = X3 - X0
    D = wp.mat33(e1[0], e2[0], e3[0], e1[1], e2[1], e3[1], e1[2], e2[2], e3[2])
    V = wp.determinant(D) / 6.0
    vcur[e] = V
    cen[e] = V * (X0 + X1 + X2 + X3) * 0.25


@wp.kernel
def k_record(pos: wp.array(dtype=wp.vec3), rest: wp.array(dtype=wp.vec3), node: int,
             comp: int, rec: wp.array(dtype=float), s: int):
    rec[s] = pos[node][comp] - rest[node][comp]


@wp.kernel
def k_sum_face(F: wp.array(dtype=wp.vec3), nodes: wp.array(dtype=wp.int32), comp: int,
               out: wp.array(dtype=float)):
    i = wp.tid()
    out[i] = F[nodes[i]][comp]


# ---------------------------------------------------------------- solver state
class Body:
    def __init__(self, pos, conn, E, nu, rho, hmin):
        self.N = len(pos)
        self.E = len(conn)
        self.rho = rho
        self.lame_l = E * nu / ((1 + nu) * (1 - 2 * nu))
        self.lame_m = E / (2 * (1 + nu))
        self.c = math.sqrt((self.lame_l + 2 * self.lame_m) / rho)
        self.dt_stab = SAFETY * hmin / self.c
        self.rest_np = pos.astype(np.float32)
        self.conn_np = conn.reshape(-1).astype(np.int32)
        # adjacency in CSR over node -> entries e*10+a
        nodes = self.conn_np
        order = np.argsort(nodes, kind="stable").astype(np.int32)
        counts = np.bincount(nodes, minlength=self.N)
        start = np.concatenate([[0], np.cumsum(counts)]).astype(np.int32)
        self.adj_start = wp.array(start, dtype=wp.int32, device=DEV)
        self.adj = wp.array(order, dtype=wp.int32, device=DEV)
        self.conn = wp.array(self.conn_np, dtype=wp.int32, device=DEV)
        self.rest = wp.array(self.rest_np, dtype=wp.vec3, device=DEV)
        self.pos = wp.array(self.rest_np.copy(), dtype=wp.vec3, device=DEV)
        self.vel = wp.zeros(self.N, dtype=wp.vec3, device=DEV)
        self.gl = wp.zeros(4 * self.E, dtype=wp.vec3, device=DEV)
        self.vol = wp.zeros(self.E, dtype=float, device=DEV)
        self.vcur = wp.zeros(self.E, dtype=float, device=DEV)
        self.cen = wp.zeros(self.E, dtype=wp.vec3, device=DEV)
        self.mass = wp.zeros(self.N, dtype=float, device=DEV)
        self.H = wp.zeros(10 * self.E, dtype=wp.vec3, device=DEV)
        self.F = wp.zeros(self.N, dtype=wp.vec3, device=DEV)
        self.Fg = wp.zeros(self.N, dtype=wp.vec3, device=DEV)
        self.pw = wp.zeros(self.N, dtype=float, device=DEV)
        self.pinmask = wp.zeros(self.N, dtype=wp.vec3, device=DEV)
        self.pinval = wp.zeros(self.N, dtype=wp.vec3, device=DEV)
        wp.launch(k_geom, dim=self.E, inputs=[self.rest, self.conn, self.gl, self.vol], device=DEV)
        wp.launch(k_mass, dim=self.N, inputs=[self.adj_start, self.adj, self.vol, float(rho), self.mass], device=DEV)
        self.vol0 = float(self.vol.numpy().sum())

    def set_pins(self, mask_np, val_np):
        self.pinmask = wp.array(mask_np.astype(np.float32), dtype=wp.vec3, device=DEV)
        self.pinval = wp.array(val_np.astype(np.float32), dtype=wp.vec3, device=DEV)
        p = self.pos.numpy()
        pv = self.rest_np + val_np.astype(np.float32)
        p = np.where(mask_np > 0.5, pv, p).astype(np.float32)
        self.pos = wp.array(p, dtype=wp.vec3, device=DEV)

    def forces(self, grav, ground_z=0.0, ground_w2=0.0, ground_on=0):
        wp.launch(k_element_forces, dim=self.E,
                  inputs=[self.pos, self.conn, self.gl, self.vol, float(self.lame_l), float(self.lame_m), self.H],
                  device=DEV)
        wp.launch(k_node_forces, dim=self.N,
                  inputs=[self.adj_start, self.adj, self.H, self.mass, wp.vec3(*grav), self.pos,
                          float(ground_z), float(ground_w2), int(ground_on), self.F], device=DEV)

    def integrate(self, dt, damp, reset=0):
        wp.launch(k_integrate, dim=self.N,
                  inputs=[self.F, self.mass, self.vel, self.pos, self.rest, self.pinmask, self.pinval,
                          float(dt), float(damp), int(reset)], device=DEV)

    def power(self):
        wp.launch(k_power, dim=self.N, inputs=[self.F, self.vel, self.pw], device=DEV)
        return float(self.pw.numpy().astype(np.float64).sum())

    def positions(self):
        return self.pos.numpy().astype(np.float64)

    def set_positions(self, x):
        self.pos = wp.array(np.asarray(x, np.float32).reshape(-1, 3), dtype=wp.vec3, device=DEV)

    def stats(self):
        """Signed volume and volume-weighted centroid of the current configuration."""
        wp.launch(k_estats, dim=self.E, inputs=[self.pos, self.conn, self.vcur, self.cen], device=DEV)
        V = self.vcur.numpy().astype(np.float64)
        c = self.cen.numpy().astype(np.float64).sum(0)
        return float(V.sum()), c / V.sum()


def linear_K(B, v):
    """K v for the infinitesimal-strain tangent at the reference configuration (matrix-free).
    Returns K v as a float64 (N,3) array, with K positive definite on the free dofs."""
    vw = wp.array(np.asarray(v, np.float32).reshape(-1, 3), dtype=wp.vec3, device=DEV)
    wp.launch(k_element_linear, dim=B.E, inputs=[vw, B.conn, B.gl, B.vol, float(B.lame_l), float(B.lame_m), B.H], device=DEV)
    wp.launch(k_gather, dim=B.N, inputs=[B.adj_start, B.adj, B.H, B.Fg], device=DEV)
    return -B.Fg.numpy().astype(np.float64)


def linear_static(B, grav, cg_max=20000, cg_rel=1e-10):
    """Equilibrium K u = m g on the free dofs with prescribed pins (u_p), by CG on K_ff.
    Solves for w with u = u_p + w: K_ff w = (m g - K u_p)_f."""
    pinm = B.pinmask.numpy().astype(np.float64).reshape(-1)
    fm = 1.0 - pinm
    up = B.pinval.numpy().astype(np.float64).reshape(-1) * pinm
    mg = (B.mass.numpy().astype(np.float64)[:, None] * np.asarray(grav, float)[None, :]).reshape(-1)
    rhs = (mg - linear_K(B, up.reshape(-1, 3)).reshape(-1)) * fm
    w = np.zeros_like(rhs)
    r = rhs.copy()
    p = r.copy()
    rr = float(r @ r)
    rhs_n = math.sqrt(rr)
    k = 0
    for k in range(cg_max):
        if rr == 0.0:
            break
        Ap = linear_K(B, p.reshape(-1, 3)).reshape(-1) * fm
        alpha = rr / float(p @ Ap)
        w += alpha * p
        r -= alpha * Ap
        rr_new = float(r @ r)
        if math.sqrt(rr_new) <= cg_rel * max(rhs_n, 1e-300):
            break
        p = r + (rr_new / rr) * p
        rr = rr_new
    u = up + w
    B.set_positions(B.rest_np.astype(np.float64) + u.reshape(-1, 3))
    print(f"  linear CG: {k + 1} iterations, rhs {rhs_n:.3e}")
    return u.reshape(-1, 3)


# ---------------------------------------------------------------- mesh helpers for the box
def box_grid(size, cells=None):
    L, w, h = size
    if cells is None:
        es = min(w, h) / ELEM_PER_H
        nx = max(2, int(round(L / es)))
        ny = 2 * max(1, int(round(w / (2 * es))))
        nz = 2 * max(1, int(round(h / (2 * es))))
    else:
        nx, ny, nz = cells
    return nx, ny, nz, L / nx, w / ny, h / nz


def fixed_x0_pins(B, nx, ny, nz, dx):
    mask = np.zeros((B.N, 3), np.float32)
    mask[:, 0] = np.where(B.rest_np[:, 0] < 1e-6 * max(dx, 1e-12), 1.0, 0.0) if False else 0.0
    xs = B.rest_np[:, 0]
    mask[np.abs(xs) < 1e-9, :] = 1.0
    return mask


def gravity_of(inp):
    g = np.array(inp.get("gravity", [0, 0, -9.81]), float)
    return g


def make_box(inp, cells=None):
    size = inp["size"]
    nx, ny, nz, dx, dy, dz = box_grid(size, cells)
    pos, conn, gof, nog, nv = build_mesh(nx, ny, nz, dx, dy, dz)
    hmin = min(dx, dy, dz)
    B = Body(pos, conn, inp["E"], inp["nu"], inp["density"], hmin)
    return B, (nx, ny, nz, dx, dy, dz), nog, gof


def tip_node(nog, nx, ny, nz):
    gi = nx + (nx + 1) * ((ny // 2) + (ny + 1) * (nz // 2))
    return int(nog[gi])


# ---------------------------------------------------------------- verbs
def omega1_est(inp):
    """Lowest bending angular frequency of the clamped box (Euler-Bernoulli, min second moment)."""
    L, w, h = inp["size"]
    I = min(w * h ** 3, h * w ** 3) / 12.0
    return 1.875 ** 2 * math.sqrt(inp["E"] * I / (inp["density"] * w * h * L ** 4))


def verb_static(inp):
    B, (nx, ny, nz, dx, dy, dz), nog, gof = make_box(inp)
    mask = fixed_x0_pins(B, nx, ny, nz, dx)
    B.set_pins(mask, np.zeros((B.N, 3)))
    g = gravity_of(inp)
    u = linear_static(B, g)
    t = tip_node(nog, nx, ny, nz)
    gn = g / np.linalg.norm(g)
    d = float(np.dot(u[t], gn))
    print(f"static: cells {nx}x{ny}x{nz}, nodes {B.N}, tets {B.E}")
    return {"tipDeflection": d}


def verb_modal(inp):
    B, (nx, ny, nz, dx, dy, dz), nog, gof = make_box(inp)
    L, w, h = inp["size"]
    E, nu, rho = inp["E"], inp["nu"], inp["density"]
    mask = fixed_x0_pins(B, nx, ny, nz, dx)
    B.set_pins(mask, np.zeros((B.N, 3)))
    # bend in the direction of smaller second moment (lowest bending mode)
    comp = 1 if w < h else 2
    Iz = w * h ** 3 / 12.0 if comp == 2 else h * w ** 3 / 12.0
    A = w * h
    f_th = 1.875 ** 2 / (2 * math.pi) * math.sqrt(E * Iz / (rho * A * L ** 4))
    # initial displacement: cubic end-load shape, 1% of L at the tip
    p = B.rest_np.astype(np.float64)
    xi = np.clip(p[:, 0] / L, 0, 1)
    disp = np.zeros((B.N, 3))
    disp[:, comp] = 0.01 * L * (3 * xi ** 2 - xi ** 3)
    pos0 = (p + disp).astype(np.float32)
    B.pos = wp.array(pos0, dtype=wp.vec3, device=DEV)
    dt = B.dt_stab
    # about 12 periods at the theoretical frequency (locking makes the true one a bit higher)
    nsteps = int(math.ceil(6.0 / f_th / dt))
    t = tip_node(nog, nx, ny, nz)
    rec = wp.zeros(nsteps, dtype=float, device=DEV)
    for s in range(nsteps):
        B.forces([0.0, 0.0, 0.0])
        B.integrate(dt, 0.0, reset=0)
        wp.launch(k_record, dim=1, inputs=[B.pos, B.rest, t, comp, rec, s], device=DEV)
    r = rec.numpy().astype(np.float64)
    if os.environ.get('SIM_DUMP'): np.save(os.environ['SIM_DUMP'], r)
    # period from upward zero crossings of the tip, gated by hysteresis (the tip carries a small
    # higher-mode wiggle near zero that would otherwise add spurious crossings)
    h = 0.3 * float(np.abs(r).max())
    ts = []
    low = False
    for s in range(1, nsteps):
        if r[s] < -h:
            low = True
        if low and r[s - 1] < 0.0 <= r[s]:
            frac = -r[s - 1] / (r[s] - r[s - 1])
            ts.append((s - 1 + frac) * dt)
            low = False
    if len(ts) < 3:
        return {"frequencyHz": float("nan")}
    T = float((ts[-1] - ts[0]) / (len(ts) - 1))
    print(f"modal: theory(min I) {f_th:.4f} Hz, measured periods {len(ts)}, steps {nsteps}")
    return {"frequencyHz": 1.0 / T}


def verb_stretch(inp):
    L, w, h = inp["size"]
    eps = float(inp["strain"])
    B, (nx, ny, nz, dx, dy, dz), nog, gof = make_box(inp)
    mask = np.zeros((B.N, 3))
    val = np.zeros((B.N, 3))
    xs = B.rest_np[:, 0].astype(np.float64)
    mask[np.abs(xs) < 1e-9, 0] = 1.0
    mask[np.abs(xs - L) < 1e-6 * L, 0] = 1.0
    val[np.abs(xs - L) < 1e-6 * L, 0] = eps * L
    # gauge: remove rigid translation in y,z and rotation about x (consistent with the uniform state)
    P = B.rest_np.astype(np.float64)
    corner = np.nonzero((np.abs(P[:, 0]) < 1e-6 * L) & (np.abs(P[:, 1]) < 1e-6 * w) & (np.abs(P[:, 2]) < 1e-6 * h))[0]
    far = np.nonzero((np.abs(P[:, 0]) < 1e-6 * L) & (np.abs(P[:, 1] - w) < 1e-6 * w) & (np.abs(P[:, 2]) < 1e-6 * h))[0]
    mask[corner, 1:] = 1.0
    mask[far, 2] = 1.0
    B.set_pins(mask, val)
    u = linear_static(B, np.zeros(3))
    p = B.positions()
    lat = (p[:, 1].max() - p[:, 1].min()) / w - 1.0
    lat_z = (p[:, 2].max() - p[:, 2].min()) / h - 1.0
    # axial stress: sum of internal nodal forces on the x=0 face over its area, from the stresses
    B.forces(np.zeros(3))
    F = B.F.numpy().astype(np.float64)
    face = np.nonzero(np.abs(B.rest_np[:, 0].astype(np.float64)) < 1e-6 * L)[0]
    R = float(F[face, 0].sum())
    stress = R / (w * h)
    print(f"stretch: cells {nx}x{ny}x{nz}, lat_z {lat_z:.6e}")
    return {"lateralStrain": 0.5 * (lat + lat_z), "axialStress": stress}


def verb_dynamic(inp):
    cells = inp["cells"]
    B, (nx, ny, nz, dx, dy, dz), nog, gof = make_box(inp, cells=cells)
    mask = fixed_x0_pins(B, nx, ny, nz, dx)
    B.set_pins(mask, np.zeros((B.N, 3)))
    run(B, inp, dx_min=min(dx, dy, dz))
    pos = B.positions()
    out = np.zeros((len(gof), 3))
    out[:] = pos[:len(gof)]
    return {"positions": [float(x) for x in out.reshape(-1)]}


def run(B, inp, dx_min, ground=None):
    dt_in = float(inp["dt"])
    steps = int(inp["steps"])
    damp = float(inp.get("damping", 0.0))
    g = gravity_of(inp)
    nsub = max(1, int(math.ceil(dt_in / B.dt_stab)))
    dt = dt_in / nsub
    gz, gw2, gon = 0.0, 0.0, 0
    if ground is not None:
        gon = 1
        gz, gw2 = ground
        dt = min(dt, 0.1 / math.sqrt(gw2)) if gw2 > 0 else dt
        nsub = int(math.ceil(dt_in / dt))
        dt = dt_in / nsub
    for s in range(steps * nsub):
        B.forces(g, gz, gw2, gon)
        B.integrate(dt, damp, reset=0)
    print(f"run: substeps {nsub}, dt {dt:.3e}, total steps {steps*nsub}")


def verb_label(inp):
    ni, nj, nk = inp["dims"]
    sx, sy, sz = inp["spacing"]
    lab = np.fromfile(inp["labels"], dtype=np.uint8)
    assert lab.size == ni * nj * nk, "label size mismatch"
    lab = lab.reshape(nk, nj, ni).transpose(2, 1, 0).reshape(-1)  # index i + ni*(j + nj*k)
    active = lab == 1
    pos, conn, gof, nog, nv = build_mesh(ni, nj, nk, sx, sy, sz, active=active)
    hmin = min(sx, sy, sz)
    B = Body(pos, conn, inp["E"], inp["nu"], inp["density"], hmin)
    B.set_pins(np.zeros((B.N, 3)), np.zeros((B.N, 3)))
    vol0 = B.stats()[0]
    gmag = float(np.linalg.norm(gravity_of(inp)))
    # penalty contact frequency: stiff enough that impact penetration (v/omega) stays well under a tenth of a voxel
    w_c = max(3.0 * math.sqrt(10.0 * max(gmag, 1e-9) / hmin), 2000.0)
    gz = float(inp["groundZ"])
    run(B, inp, dx_min=hmin, ground=(gz, w_c * w_c))
    vol1, cen = B.stats()
    p = B.positions()
    return {"volume0": vol0, "volume1": vol1, "minZ": float(p[:, 2].min()),
            "centroid": [float(x) for x in cen], "nodes": int(nv), "tets": int(B.E)}


VERBS = {"static": verb_static, "modal": verb_modal, "stretch": verb_stretch,
         "dynamic": verb_dynamic, "label": verb_label}

if __name__ == "__main__":
    verb, inp_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
    inp = json.load(open(inp_path))
    out = VERBS[verb](inp)
    json.dump(out, open(out_path, "w"))
    print(json.dumps(out))
