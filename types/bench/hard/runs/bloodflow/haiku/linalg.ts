// Dense linear algebra for the network solvers. Row-major Float64Array throughout.

export interface LU { n: number; a: Float64Array; piv: Int32Array; }

/** LU factorisation with partial pivoting (copies the input). */
export function luFactor(src: Float64Array, n: number): LU {
  const a = Float64Array.from(src);
  const piv = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    let p = k, best = Math.abs(a[k * n + k]);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(a[i * n + k]);
      if (v > best) { best = v; p = i; }
    }
    piv[k] = p;
    if (p !== k) for (let j = 0; j < n; j++) { const t = a[k * n + j]; a[k * n + j] = a[p * n + j]; a[p * n + j] = t; }
    const d = a[k * n + k];
    if (d === 0) throw new Error("singular matrix");
    for (let i = k + 1; i < n; i++) {
      const f = a[i * n + k] / d;
      a[i * n + k] = f;
      if (f !== 0) for (let j = k + 1; j < n; j++) a[i * n + j] -= f * a[k * n + j];
    }
  }
  return { n, a, piv };
}

/** Solve A x = b with a factorisation from luFactor. */
export function luSolve(f: LU, b: Float64Array): Float64Array<ArrayBuffer> {
  const { n, a, piv } = f;
  const x = Float64Array.from(b);
  for (let k = 0; k < n; k++) { const p = piv[k]; if (p !== k) { const t = x[k]; x[k] = x[p]; x[p] = t; } }
  for (let i = 0; i < n; i++) { let s = x[i]; for (let j = 0; j < i; j++) s -= a[i * n + j] * x[j]; x[i] = s; }
  for (let i = n - 1; i >= 0; i--) { let s = x[i]; for (let j = i + 1; j < n; j++) s -= a[i * n + j] * x[j]; x[i] = s / a[i * n + i]; }
  return x;
}

export function matmul(A: Float64Array, B: Float64Array, n: number): Float64Array<ArrayBuffer> {
  const C = new Float64Array(n * n);
  for (let i = 0; i < n; i++)
    for (let k = 0; k < n; k++) {
      const aik = A[i * n + k];
      if (aik === 0) continue;
      for (let j = 0; j < n; j++) C[i * n + j] += aik * B[k * n + j];
    }
  return C;
}

/** Matrix exponential by scaling and squaring with a Taylor series. */
export function expm(A: Float64Array, n: number): Float64Array<ArrayBuffer> {
  let norm = 0;
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < n; j++) s += Math.abs(A[i * n + j]); norm = Math.max(norm, s); }
  let s = 0;
  while (norm / 2 ** s > 0.25) s++;
  const scale = 2 ** -s;
  const X = Float64Array.from(A, (v) => v * scale);
  const E = new Float64Array(n * n);
  for (let i = 0; i < n; i++) E[i * n + i] = 1;
  let term = Float64Array.from(E);
  for (let k = 1; k <= 24; k++) {
    term = matmul(term, X, n);
    for (let i = 0; i < n * n; i++) term[i] /= k;
    for (let i = 0; i < n * n; i++) E[i] += term[i];
  }
  let R = E;
  for (let i = 0; i < s; i++) R = matmul(R, R, n);
  return R;
}

/** Matrix power by repeated squaring. */
export function matpow(A: Float64Array, n: number, p: number): Float64Array<ArrayBuffer> {
  let R = new Float64Array(n * n);
  for (let i = 0; i < n; i++) R[i * n + i] = 1;
  let B = Float64Array.from(A);
  let e = p;
  while (e > 0) {
    if (e & 1) R = matmul(R, B, n);
    e >>= 1;
    if (e > 0) B = matmul(B, B, n);
  }
  return R;
}
