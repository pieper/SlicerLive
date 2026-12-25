"""Tetrahedral co-rotational FEM soft tissue in NVIDIA Warp (CPU, float64).

  python sim.py <static|modal|stretch|dynamic|label> <in.json> <out.json>

One element kernel serves linear (T4) and quadratic (T10) tetrahedra: it is driven by per-element
shape-gradient tables (see fem.py). Bending verbs use T10 (linear tets lock); `dynamic` and `label`
use T4 on the grid the task specifies. run.ts is the same algorithm in WGSL (float32).

State is the displacement u = x - X, so small strains keep full precision. The material is the
co-rotational energy  mu |S - I|^2 + lam/2 tr(S - I)^2,  F = R S, with S - I found by a Newton
square root of F^T F written in terms of the displacement gradient (no cancellation).
"""
import json, sys, time
import numpy as np
import warp as wp
import fem

wp.config.quiet = True
wp.init()
DEV = "cpu"
SQRT_ITERS = 5


@wp.func
def stress(H: wp.mat33d, mu: wp.float64, lam: wp.float64, linear: int):
    I = wp.identity(n=3, dtype=wp.float64)
    Ht = wp.transpose(H)
    half = wp.float64(0.5)
    if linear != 0:
        return mu * (H + Ht) + lam * wp.trace(H) * I
    C = H + Ht + Ht * H                     # F^T F - I
    D = half * C                            # S - I, first Newton iterate
    for _ in range(SQRT_ITERS):
        D = half * (D + wp.inverse(I + D) * (C - D))
    D = half * (D + wp.transpose(D))
    R = (I + H) * wp.inverse(I + D)
    return R * (wp.float64(2.0) * mu * D + lam * wp.trace(D) * I)


@wp.kernel
def elem_forces(u: wp.array(dtype=wp.vec3d), elems: wp.array2d(dtype=wp.int32),
                G: wp.array3d(dtype=wp.vec3d), W: wp.array2d(dtype=wp.float64),
                mu: wp.float64, lam: wp.float64, linear: int, ef: wp.array2d(dtype=wp.vec3d)):
    e = wp.tid()
    nn = elems.shape[1]
    for a in range(nn):
        ef[e, a] = wp.vec3d(wp.float64(0.0), wp.float64(0.0), wp.float64(0.0))
    for q in range(W.shape[1]):
        H = wp.mat33d()
        for a in range(nn):
            H += wp.outer(u[elems[e, a]], G[e, q, a])
        P = stress(H, mu, lam, linear) * W[e, q]
        for a in range(nn):
            ef[e, a] = ef[e, a] - P * G[e, q, a]


@wp.kernel
def gather(start: wp.array(dtype=wp.int32), adjE: wp.array(dtype=wp.int32), adjA: wp.array(dtype=wp.int32),
           ef: wp.array2d(dtype=wp.vec3d), f: wp.array(dtype=wp.vec3d)):
    i = wp.tid()
    s = wp.vec3d(wp.float64(0.0), wp.float64(0.0), wp.float64(0.0))
    for k in range(start[i], start[i + 1]):
        s += ef[adjE[k], adjA[k]]
    f[i] = s


@wp.kernel
def integrate(start: wp.array(dtype=wp.int32), adjE: wp.array(dtype=wp.int32), adjA: wp.array(dtype=wp.int32),
              ef: wp.array2d(dtype=wp.vec3d), invm: wp.array(dtype=wp.float64), fix: wp.array(dtype=wp.int32),
              X: wp.array(dtype=wp.vec3d), g: wp.vec3d, damp: wp.float64, dt: wp.float64,
              use_ground: int, ground: wp.float64,
              u: wp.array(dtype=wp.vec3d), v: wp.array(dtype=wp.vec3d)):
    i = wp.tid()
    s = wp.vec3d(wp.float64(0.0), wp.float64(0.0), wp.float64(0.0))
    for k in range(start[i], start[i + 1]):
        s += ef[adjE[k], adjA[k]]
    vi = (v[i] + dt * (s * invm[i] + g)) / (wp.float64(1.0) + damp * dt)
    m = fix[i]
    zero = wp.float64(0.0)
    if (m & 1) != 0:
        vi = wp.vec3d(zero, vi[1], vi[2])
    if (m & 2) != 0:
        vi = wp.vec3d(vi[0], zero, vi[2])
    if (m & 4) != 0:
        vi = wp.vec3d(vi[0], vi[1], zero)
    ui = u[i] + dt * vi
    if use_ground != 0:
        if X[i][2] + ui[2] < ground:                 # rigid frictionless plane: project, kill inward velocity
            ui = wp.vec3d(ui[0], ui[1], ground - X[i][2])
            if vi[2] < zero:
                vi = wp.vec3d(vi[0], vi[1], zero)
    u[i] = ui
    v[i] = vi


class Body:
    def __init__(self, X, elems, E, nu, rho):
        self.X, self.elems = X, elems
        self.N, self.E = X.shape[0], elems.shape[0]
        self.mu, self.lam = fem.lame(E, nu)
        G, W, vol = fem.element_tables(X, elems)
        self.G, self.W, self.vol = G, W, vol
        self.mass = fem.lumped_mass(elems, vol, rho, self.N)
        start, adjE, adjA = fem.adjacency(elems, self.N)
        self.fixmask = np.zeros(self.N, np.int32)
        a = lambda x, t: wp.array(x, dtype=t, device=DEV)
        self.w_X = a(X, wp.vec3d)
        self.w_elems = a(elems, wp.int32)
        self.w_G = a(G.transpose(0, 1, 2, 3).reshape(self.E, G.shape[1], G.shape[2], 3), wp.vec3d)
        self.w_W = a(W, wp.float64)
        self.w_start, self.w_adjE, self.w_adjA = a(start, wp.int32), a(adjE, wp.int32), a(adjA, wp.int32)
        self.w_u = wp.zeros(self.N, dtype=wp.vec3d, device=DEV)
        self.w_v = wp.zeros(self.N, dtype=wp.vec3d, device=DEV)
        self.w_p = wp.zeros(self.N, dtype=wp.vec3d, device=DEV)
        self.w_f = wp.zeros(self.N, dtype=wp.vec3d, device=DEV)
        self.w_ef = wp.zeros((self.E, elems.shape[1]), dtype=wp.vec3d, device=DEV)
        self.w_invm = a(1.0 / self.mass, wp.float64)
        self.u = self.w_u.numpy()       # zero-copy views on the CPU device
        self.v = self.w_v.numpy()
        self.p = self.w_p.numpy()
        self.f = self.w_f.numpy()

    def internal_force(self, disp, linear):
        """f_int(disp) per node (N,3); linear=1 gives -K disp."""
        self.p[:] = disp
        wp.launch(elem_forces, dim=self.E, inputs=[self.w_p, self.w_elems, self.w_G, self.w_W, self.mu, self.lam, linear], outputs=[self.w_ef], device=DEV)
        wp.launch(gather, dim=self.N, inputs=[self.w_start, self.w_adjE, self.w_adjA, self.w_ef], outputs=[self.w_f], device=DEV)
        return self.f.copy()

    def solve_static(self, fext, u0, outer=3, tol=1e-10, max_iter=20000):
        """Equilibrium f_ext + f_int(u) = 0 with fixed dofs held at u0: modified Newton, each step a
        Jacobi-preconditioned conjugate-gradient solve with the linear stiffness (matrix-free)."""
        free = np.stack([(self.fixmask & b) == 0 for b in (1, 2, 4)], 1).astype(np.float64)
        dinv = free / fem.diag_stiffness(self.elems, self.G, self.W, self.mu, self.lam, self.N)
        u = u0.copy(); iters = 0; last = None
        for _ in range(outer):
            r = (fext + self.internal_force(u, 0)) * free
            x = np.zeros_like(u); z = dinv * r; p = z.copy(); rz = float((r * z).sum()); rz0 = rz
            if rz0 == 0.0:
                break
            for it in range(max_iter):
                Ap = -self.internal_force(p, 1) * free
                alpha = rz / float((p * Ap).sum())
                x += alpha * p; r -= alpha * Ap
                z = dinv * r; rz_new = float((r * z).sum()); iters += 1
                if rz_new <= tol * tol * rz0:
                    break
                p = z + (rz_new / rz) * p; rz = rz_new
            xn = float(np.sqrt((x * x).sum()))
            # outside the linear range the correction stops contracting: keep what we have (the
            # first pass is the linear solution)
            if last is not None and xn > 0.3 * last:
                break
            u += x; last = xn
        self.cg_iters = iters
        return u

    def stepper(self, g, damp, dt, ground=None):
        self.w_fix = wp.array(self.fixmask, dtype=wp.int32, device=DEV)
        c1 = wp.launch(elem_forces, dim=self.E, inputs=[self.w_u, self.w_elems, self.w_G, self.w_W, self.mu, self.lam, 0], outputs=[self.w_ef], device=DEV, record_cmd=True)
        c2 = wp.launch(integrate, dim=self.N, inputs=[self.w_start, self.w_adjE, self.w_adjA, self.w_ef, self.w_invm, self.w_fix, self.w_X,
                                                    wp.vec3d(*[float(x) for x in g]), float(damp), float(dt), 0 if ground is None else 1, 0.0 if ground is None else float(ground)],
                       outputs=[self.w_u, self.w_v], device=DEV, record_cmd=True)

        def step(n):
            for _ in range(n):
                c1.launch(); c2.launch()
        return step


def beam_cells(size, nu):
    """T10 cells for a bending beam: near-cubic cells, one through the thin direction (two if nearly
    incompressible)."""
    L, w, h = size
    s = min(w, h) / (2 if nu > 0.35 else 1)
    return [int(min(max(np.ceil(L / s), 10), 60)), int(min(max(round(w / s), 1), 8)), int(min(max(round(h / s), 1), 8))]


def beam_body(inp):
    size = inp["size"]; cells = beam_cells(size, inp["nu"])
    X, elems = fem.grid_mesh(size, cells, 2)
    b = Body(X, elems, inp["E"], inp["nu"], inp["density"])
    b.fixmask[X[:, 0] < 1e-9 * size[0]] = 7
    b.cells = cells
    n = [2 * c + 1 for c in cells]
    b.tip = (n[0] - 1) + n[0] * (cells[1] + n[1] * cells[2])
    return b


def do_static(inp):
    b = beam_body(inp)
    g = np.array(inp["gravity"], float)
    # loads are in the linear range, so equilibrium is one solve with the small-strain stiffness of the
    # same material (modified Newton with that stiffness does not contract for slender beams)
    u = b.solve_static(b.mass[:, None] * g[None, :], np.zeros((b.N, 3)), outer=1)
    gn = np.linalg.norm(g)
    d = float(u[b.tip] @ g / gn) if gn > 0 else 0.0
    print(f"static: cells {b.cells} nodes {b.N} tets {b.E} cg iters {b.cg_iters}")
    return {"tipDeflection": d}


def do_modal(inp):
    b = beam_body(inp)
    L, w, h = inp["size"]; E, rho = inp["E"], inp["density"]
    g = np.array(inp["gravity"], float); g[0] = 0.0          # transverse part excites bending
    if np.linalg.norm(g) < 1e-12:
        g = np.array([0.0, 0.0, -9.81])
    dirn = g / np.linalg.norm(g)
    t_thick = h if abs(dirn[2]) >= abs(dirn[1]) else w
    # rough beam-theory numbers, used only to size the excitation, the sampling and the run length
    T_est = 1.0 / (0.5596 * t_thick / L ** 2 * np.sqrt(E / (12 * rho)))
    d_est = 1.5 * rho * np.linalg.norm(g) * L ** 4 / (E * t_thick ** 2)
    if d_est > 1e-3 * L:
        g = g * (1e-3 * L / d_est)
    cell = [L / b.cells[0], w / b.cells[1], h / b.cells[2]]
    _, dt = fem.stable_substeps(1.0, cell, E, inp["nu"], rho, 2)
    m = max(1, int(T_est / 200 / dt))
    step = b.stepper(g, 0.0, dt)
    ts, ys = [0.0], [0.0]; nsteps = 0; t0 = time.time()
    target = 2.6 * T_est
    while True:
        while nsteps * dt < target:
            step(m); nsteps += m
            ts.append(nsteps * dt); ys.append(float(b.u[b.tip] @ dirn))
        y = np.array(ys); z = y - 0.5 * (y.max() + y.min())
        ups = int(np.count_nonzero((z[:-1] < 0) & (z[1:] >= 0)))
        if ups >= 3 or target > 12 * T_est or time.time() - t0 > 600:
            break
        target += 0.5 * T_est
    f = fem.fit_frequency(ts, ys)
    el = time.time() - t0
    print(f"modal: cells {b.cells} nodes {b.N} tets {b.E} dt {dt:.3e} steps {nsteps} ({nsteps/el:.0f} steps/s) samples {len(ts)}")
    return {"frequencyHz": float(f)}


def do_stretch(inp):
    size = inp["size"]; L, w, h = size
    s = min(w, h)
    cells = [int(min(max(round(L / s), 2), 8)), int(min(max(round(w / s), 1), 4)), int(min(max(round(h / s), 1), 4))]
    X, elems = fem.grid_mesh(size, cells, 2)
    b = Body(X, elems, inp["E"], inp["nu"], 1000.0)
    x0 = X[:, 0] < 1e-9 * L; x1 = X[:, 0] > L * (1 - 1e-9)
    b.fixmask[x0 | x1] = 1                                   # axial only: the faces slide in y and z
    n = [2 * c + 1 for c in cells]
    b.fixmask[0] |= 6                                        # remove rigid translation in y, z
    b.fixmask[n[0] * (n[1] - 1)] |= 4                        # ... and rotation about x
    u0 = np.zeros((b.N, 3)); u0[:, 0] = inp["strain"] * X[:, 0]
    u = b.solve_static(np.zeros((b.N, 3)), u0, outer=4)
    fint = b.internal_force(u, 0)
    stress_ = float(-fint[x1, 0].sum() / (w * h))
    ey = (u[X[:, 1] > w * (1 - 1e-9), 1].mean() - u[X[:, 1] < 1e-9 * w, 1].mean()) / w
    ez = (u[X[:, 2] > h * (1 - 1e-9), 2].mean() - u[X[:, 2] < 1e-9 * h, 2].mean()) / h
    print(f"stretch: cells {cells} nodes {b.N} cg iters {b.cg_iters}")
    return {"lateralStrain": float(0.5 * (ey + ez)), "axialStress": stress_}


def do_dynamic(inp):
    size, cells = inp["size"], inp["cells"]
    X, elems = fem.grid_mesh(size, cells, 1)
    b = Body(X, elems, inp["E"], inp["nu"], inp["density"])
    if inp.get("fixed", "x0") == "x0":
        b.fixmask[X[:, 0] < 1e-9 * size[0]] = 7
    cell = [size[0] / cells[0], size[1] / cells[1], size[2] / cells[2]]
    nsub, _ = fem.stable_substeps(inp["dt"], cell, inp["E"], inp["nu"], inp["density"], 1)
    step = b.stepper(inp["gravity"], inp.get("damping", 0.0), inp["dt"] / nsub)
    t0 = time.time(); step(inp["steps"] * nsub); el = time.time() - t0
    print(f"dynamic: nodes {b.N} tets {b.E} substeps/step {nsub}, {inp['steps']*nsub/el:.0f} substeps/s")
    return {"positions": (X + b.u).ravel().tolist()}


WORK_BUDGET = 2.0e9     # tets x substeps we allow before meshing blocks of voxels instead of voxels


def label_plan(nvox, spacing, inp):
    """Coarsening factor c (mesh c^3-voxel blocks) so the run fits the time limit on one CPU core.
    run.ts has the same rule with a GPU-sized budget."""
    c = 1
    while c < 8:
        nsub, _ = fem.stable_substeps(inp["dt"], [s * c for s in spacing], inp["E"], inp["nu"], inp["density"], 1)
        if 6.0 * nvox / c ** 3 * nsub * inp["steps"] <= WORK_BUDGET:
            break
        c += 1
    return c


def do_label(inp):
    dims, spacing = inp["dims"], inp["spacing"]
    labels = np.fromfile(inp["labels"], dtype=np.uint8)
    nvox = int(np.count_nonzero(labels == 1))
    c = label_plan(nvox, spacing, inp); f = 1.0
    X, elems, ncell = fem.voxel_mesh(labels, dims, spacing, c)
    if c > 1:       # a block mesh: scale it about its centre so it holds exactly the labelled volume
        f = (nvox * spacing[0] * spacing[1] * spacing[2] / (ncell * c ** 3 * spacing[0] * spacing[1] * spacing[2])) ** (1.0 / 3.0)
        mid = 0.5 * (X.min(0) + X.max(0))
        X = mid + f * (X - mid)
    b = Body(X, elems, inp["E"], inp["nu"], inp["density"])
    nsub, _ = fem.stable_substeps(inp["dt"], [s * c * min(f, 1.0) for s in spacing], inp["E"], inp["nu"], inp["density"], 1)
    step = b.stepper(inp["gravity"], inp.get("damping", 0.0), inp["dt"] / nsub, ground=inp["groundZ"])
    t0 = time.time(); step(inp["steps"] * nsub); el = time.time() - t0
    x = X + b.u
    p = x[elems]
    vols = np.linalg.det(np.stack([p[:, 1] - p[:, 0], p[:, 2] - p[:, 0], p[:, 3] - p[:, 0]], -1)) / 6.0
    cen = (vols[:, None] * p.mean(1)).sum(0) / vols.sum()
    print(f"label: voxels {nvox} coarsen {c} nodes {b.N} tets {b.E} substeps/step {nsub}, {inp['steps']*nsub/max(el,1e-9):.0f} substeps/s")
    return {"volume0": float(b.vol.sum()), "volume1": float(vols.sum()), "minZ": float(x[:, 2].min()),
            "centroid": [float(a) for a in cen], "nodes": int(b.N), "tets": int(b.E)}


VERBS = {"static": do_static, "modal": do_modal, "stretch": do_stretch, "dynamic": do_dynamic, "label": do_label}

if __name__ == "__main__":
    verb, fin, fout = sys.argv[1:4]
    with open(fin) as fh:
        inp = json.load(fh)
    t0 = time.time()
    out = VERBS[verb](inp)
    with open(fout, "w") as fh:
        json.dump(out, fh)
    print(f"{verb}: {time.time()-t0:.1f} s", {k: (v if not isinstance(v, list) or len(v) < 8 else f"[{len(v)} numbers]") for k, v in out.items()})
