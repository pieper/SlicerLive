# scipy reference: convergence of the meshes against beam theory, and omega_max calibration.
import sys, numpy as np, scipy.sparse as sp, scipy.sparse.linalg as spl
import fem

def assemble(X, elems, mu, lam):
    G, W, vol = fem.element_tables(X, elems)
    E, nq, nn, _ = G.shape
    N = X.shape[0]
    I = np.eye(3)
    # K_ab,ij = W[lam G_ai G_bj + mu G_aj G_bi + mu d_ij G_a.G_b]
    Ke = lam * np.einsum('eq,eqai,eqbj->eaibj', W, G, G) + mu * np.einsum('eq,eqaj,eqbi->eaibj', W, G, G) \
        + mu * np.einsum('eq,eqak,eqbk,ij->eaibj', W, G, G, I)
    dof = (3 * elems[:, :, None] + np.arange(3)).reshape(E, nn * 3)
    rows = np.repeat(dof, nn * 3, 1).ravel(); cols = np.tile(dof, (1, nn * 3)).ravel()
    K = sp.csr_matrix((Ke.reshape(E, -1).ravel(), (rows, cols)), shape=(3 * N, 3 * N))
    return K, vol

def beam(L, w, h, cells, order, E=1e6, nu=0.3, rho=1000., g=9.81):
    mu, lam = fem.lame(E, nu)
    X, elems = fem.grid_mesh([L, w, h], cells, order)
    K, vol = assemble(X, elems, mu, lam)
    m = fem.lumped_mass(elems, vol, rho, X.shape[0])
    free = np.repeat(X[:, 0] > 1e-12, 3)
    f = np.zeros((X.shape[0], 3)); f[:, 2] = -m * g
    Kff = K[free][:, free]
    u = np.zeros(3 * X.shape[0]); u[free] = spl.spsolve(Kff.tocsc(), f.ravel()[free])
    tip = np.argmin(((X - [L, w / 2, h / 2]) ** 2).sum(1))
    d = -u[3 * tip + 2]
    I = w * h ** 3 / 12; A = w * h
    th = rho * g * A * L ** 4 / (8 * E * I)
    Mff = np.repeat(m, 3)[free]
    lmax = spl.eigsh(Kff, k=1, M=sp.diags(Mff), which='LM', return_eigenvectors=False)[0]
    lmin = spl.eigsh(Kff.tocsc(), k=1, M=sp.diags(Mff).tocsc(), sigma=0, which='LM', return_eigenvectors=False)[0]
    fth = 1.875104 ** 2 / (2 * np.pi) * np.sqrt(E * I / (rho * A * L ** 4))
    cell = [L / cells[0], w / cells[1], h / cells[2]]
    n, crit = fem.stable_substeps(1.0, cell, E, nu, rho, order)
    print(f"L/h={L/h:5.1f} w/h={w/h:4.1f} cells={cells} o={order} nu={nu} N={X.shape[0]} d/th={d/th:.4f} f/fth={np.sqrt(lmin)/(2*np.pi)/fth:.4f} dtcrit_true/dt_used={2/np.sqrt(lmax)/crit:.3f} steps/period={1/fth/(2/np.sqrt(lmax)):.0f}")

if __name__ == "__main__":
    for nu in (0.0, 0.3, 0.45):
        beam(1, .1, .1, [5, 1, 1], 2, nu=nu)
        beam(1, .1, .1, [10, 1, 1], 2, nu=nu)
        beam(1, .1, .1, [20, 2, 2], 2, nu=nu)
        beam(1, .1, .1, [40, 4, 4], 1, nu=nu)
        beam(1, .1, .1, [80, 8, 8], 1, nu=nu)
    beam(2, .1, .05, [20, 1, 1], 2)
    beam(2, .1, .05, [20, 2, 1], 2)
    beam(2, .05, .1, [20, 1, 1], 2)
    beam(1, .02, .02, [25, 1, 1], 2)
    beam(1, .02, .02, [50, 1, 1], 2)
    beam(1, .3, .05, [10, 3, 1], 2)
    beam(1, .3, .05, [20, 6, 1], 2)
