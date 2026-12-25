"""Mesh building and bookkeeping shared by the Warp solver (sim.py). Pure numpy, no element loops.

Elements are tetrahedra, linear (T4, 1 quadrature point) or quadratic (T10, 4 points). Everything a
solver needs is two tables: G[e,q,a] = gradient of shape function a at quadrature point q, and
W[e,q] = quadrature weight times volume. run.ts builds the same tables in TypeScript.
"""
import itertools
import numpy as np

PERMS = list(itertools.permutations(range(3)))          # the 6 Kuhn tetrahedra of a cell
EDGES = [(0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3)]  # T10 mid-edge node order
GA, GB = 0.5854101966249685, 0.1381966011250105          # 4-point degree-2 rule


def kuhn_corners():
    """6 tets x 4 corners x 3 offsets (0/1), positively oriented."""
    out = []
    for p in PERMS:
        e = np.eye(3, dtype=np.int64)
        v = [np.zeros(3, np.int64), e[p[0]], e[p[0]] + e[p[1]], np.ones(3, np.int64)]
        sign = np.linalg.det(np.array([v[1], v[2], v[3]], float))
        if sign < 0:
            v[1], v[2] = v[2], v[1]
        out.append(v)
    return np.array(out)


KUHN = kuhn_corners()


def cells_to_elems(cell_ijk, order):
    """cell_ijk (C,3) integer cell origins -> element node coordinates on the (order x finer) lattice,
    shape (C*6, nn, 3)."""
    c = np.asarray(cell_ijk, np.int64)
    corners = (c[:, None, None, :] + KUHN[None]) * order            # (C,6,4,3)
    corners = corners.reshape(-1, 4, 3)
    if order == 1:
        return corners
    mids = np.stack([(corners[:, a] + corners[:, b]) // 2 for a, b in EDGES], axis=1)
    return np.concatenate([corners, mids], axis=1)


def grid_mesh(size, cells, order=1):
    """Box [0,size] split into cells; nodes on the full lattice, index i + (n0+1)*(j + (n1+1)*k)."""
    n = np.array(cells, np.int64) * order
    ijk = np.stack(np.meshgrid(np.arange(cells[0]), np.arange(cells[1]), np.arange(cells[2]), indexing="ij"), -1).reshape(-1, 3)
    lat = cells_to_elems(ijk, order)
    elems = (lat[..., 0] + (n[0] + 1) * (lat[..., 1] + (n[1] + 1) * lat[..., 2])).astype(np.int32)
    k, j, i = np.meshgrid(np.arange(n[2] + 1), np.arange(n[1] + 1), np.arange(n[0] + 1), indexing="ij")
    X = np.stack([i.ravel() * size[0] / n[0], j.ravel() * size[1] / n[1], k.ravel() * size[2] / n[2]], -1).astype(np.float64)
    return X, elems


def voxel_mesh(labels, dims, spacing, coarsen=1):
    """T4 mesh of the voxels with label 1 (optionally of c x c x c blocks of them)."""
    lab = (np.asarray(labels).reshape(dims[2], dims[1], dims[0]) == 1)
    c = coarsen
    if c > 1:
        pad = [(0, (-s) % c) for s in lab.shape]
        lab = np.pad(lab, pad)
        s = lab.shape
        frac = lab.reshape(s[0] // c, c, s[1] // c, c, s[2] // c, c).sum(axis=(1, 3, 5))
        # a block is meshed when at least t of its voxels are labelled; t is chosen so the meshed
        # volume is as close as possible to the labelled volume
        hist = np.bincount(frac.ravel(), minlength=c ** 3 + 1)
        above = np.cumsum(hist[::-1])[::-1]                       # blocks with count >= t
        t = 1 + int(np.argmin(np.abs(above[1:] * c ** 3 - int(lab.sum()))))
        lab = frac >= t
    kk, jj, ii = np.nonzero(lab)
    ijk = np.stack([ii, jj, kk], -1)
    lat = cells_to_elems(ijk, 1)
    d = np.array([lab.shape[2], lab.shape[1], lab.shape[0]], np.int64) + 1
    key = lat[..., 0] + d[0] * (lat[..., 1] + d[1] * lat[..., 2])
    uniq, inv = np.unique(key, return_inverse=True)
    elems = inv.reshape(key.shape).astype(np.int32)
    i = uniq % d[0]; j = (uniq // d[0]) % d[1]; k = uniq // (d[0] * d[1])
    X = np.stack([i * spacing[0] * c, j * spacing[1] * c, k * spacing[2] * c], -1).astype(np.float64)
    return X, elems, int(ijk.shape[0])


def element_tables(X, elems):
    """G (E,nq,nn,3), W (E,nq), vol (E)."""
    x = X[elems[:, :4]]
    Dm = np.stack([x[:, 1] - x[:, 0], x[:, 2] - x[:, 0], x[:, 3] - x[:, 0]], -1)   # columns = edges
    vol = np.linalg.det(Dm) / 6.0
    inv = np.linalg.inv(Dm)                                                        # rows = grad L1..L3
    gL = np.concatenate([-inv.sum(1, keepdims=True), inv], 1)                      # (E,4,3)
    if elems.shape[1] == 4:
        return gL[:, None].copy(), vol[:, None].copy(), vol
    E = elems.shape[0]
    G = np.zeros((E, 4, 10, 3)); W = np.repeat(vol[:, None] / 4.0, 4, 1)
    for q in range(4):
        L = np.full(4, GB); L[q] = GA
        for a in range(4):
            G[:, q, a] = (4 * L[a] - 1) * gL[:, a]
        for m, (a, b) in enumerate(EDGES):
            G[:, q, 4 + m] = 4 * (L[a] * gL[:, b] + L[b] * gL[:, a])
    return G, W, vol


def lumped_mass(elems, vol, rho, n_nodes):
    """Row-sum lumping for T4; HRZ (scaled diagonal) lumping for T10, which stays positive."""
    m = np.zeros(n_nodes)
    if elems.shape[1] == 4:
        for a in range(4):
            np.add.at(m, elems[:, a], rho * vol / 4)
    else:
        for a in range(10):
            np.add.at(m, elems[:, a], rho * vol * (1 / 36 if a < 4 else 4 / 27))
    return m


def adjacency(elems, n_nodes):
    """CSR node -> (element, local index) so a node can gather its forces without atomics."""
    E, nn = elems.shape
    flat = elems.ravel()
    order = np.argsort(flat, kind="stable")
    start = np.zeros(n_nodes + 1, np.int32)
    np.cumsum(np.bincount(flat, minlength=n_nodes), out=start[1:])
    return start, (order // nn).astype(np.int32), (order % nn).astype(np.int32)


def diag_stiffness(elems, G, W, mu, lam, n_nodes):
    """Diagonal of the linear stiffness matrix, per node and component (Jacobi preconditioner)."""
    d = np.zeros((n_nodes, 3))
    g2 = (G ** 2).sum(-1)                                             # (E,nq,nn)
    for a in range(elems.shape[1]):
        np.add.at(d, elems[:, a], (W[..., None] * ((lam + mu) * G[:, :, a] ** 2 + mu * g2[:, :, a, None])).sum(1))
    return d


def lame(E, nu):
    return E / (2 * (1 + nu)), E * nu / ((1 + nu) * (1 - 2 * nu))


def stable_substeps(dt, cell, E, nu, rho, order=1):
    """Explicit steps needed inside one dt. Deterministic doubles so sim.py and run.ts agree exactly."""
    mu, lam = lame(E, nu)
    cp = np.sqrt((lam + 2 * mu) / rho)
    h = 1.0 / np.sqrt(1.0 / (cell[0] * cell[0]) + 1.0 / (cell[1] * cell[1]) + 1.0 / (cell[2] * cell[2]))
    crit = (0.5 if order == 1 else 0.3) * h / cp
    return max(1, int(np.ceil(dt / crit - 1e-9))), crit


def fit_frequency(t, y):
    """Frequency (Hz) of the dominant sinusoid in y(t): mean crossings for a first guess, then a
    least-squares scan of a + b cos wt + c sin wt."""
    t = np.asarray(t, float); y = np.asarray(y, float)
    z = y - 0.5 * (y.max() + y.min())
    idx = np.nonzero((z[:-1] < 0) & (z[1:] >= 0))[0]
    if len(idx) < 2:
        idx2 = np.nonzero(z[:-1] * z[1:] < 0)[0]
        if len(idx2) < 2:
            return float("nan")
        tc = t[idx2] - z[idx2] * (t[idx2 + 1] - t[idx2]) / (z[idx2 + 1] - z[idx2])
        w0 = np.pi / np.mean(np.diff(tc))
    else:
        tc = t[idx] - z[idx] * (t[idx + 1] - t[idx]) / (z[idx + 1] - z[idx])
        w0 = 2 * np.pi / np.mean(np.diff(tc))

    def resid(w):
        A = np.stack([np.ones_like(t), np.cos(w * t), np.sin(w * t)], 1)
        c, *_ = np.linalg.lstsq(A, y, rcond=None)
        r = y - A @ c
        return float(r @ r)
    lo, hi = 0.8 * w0, 1.25 * w0
    for _ in range(6):
        ws = np.linspace(lo, hi, 41)
        rs = [resid(w) for w in ws]
        k = int(np.argmin(rs))
        lo, hi = ws[max(k - 1, 0)], ws[min(k + 1, 40)]
    return 0.5 * (lo + hi) / (2 * np.pi)
