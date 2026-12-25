// Forsythe-Malcolm-Moler cubic spline, as used by OpenSim's SimmSpline (linear extrapolation beyond the ends).
export class Spline {
  b: number[]; c: number[]; d: number[];
  constructor(public x: number[], public y: number[]) {
    const n = x.length;
    const b = new Array(n).fill(0), c = new Array(n).fill(0), d = new Array(n).fill(0);
    this.b = b; this.c = c; this.d = d;
    if (n < 2) return;
    if (n < 3) { b[0] = b[1] = (y[1] - y[0]) / (x[1] - x[0]); return; }
    const nm1 = n - 1;
    d[0] = x[1] - x[0];
    c[1] = (y[1] - y[0]) / d[0];
    for (let i = 1; i < nm1; i++) {
      d[i] = x[i + 1] - x[i];
      b[i] = 2 * (d[i - 1] + d[i]);
      c[i + 1] = (y[i + 1] - y[i]) / d[i];
      c[i] = c[i + 1] - c[i];
    }
    b[0] = -d[0]; b[nm1] = -d[nm1 - 1]; c[0] = 0; c[nm1] = 0;
    if (n > 3) {
      c[0] = c[2] / (x[3] - x[1]) - c[1] / (x[2] - x[0]);
      c[nm1] = c[nm1 - 1] / (x[nm1] - x[nm1 - 2]) - c[nm1 - 2] / (x[nm1 - 1] - x[nm1 - 3]);
      c[0] = c[0] * d[0] * d[0] / (x[3] - x[0]);
      c[nm1] = -c[nm1] * d[nm1 - 1] * d[nm1 - 1] / (x[nm1] - x[nm1 - 3]);
    }
    for (let i = 1; i < n; i++) {
      const t = d[i - 1] / b[i - 1];
      b[i] = b[i] - t * d[i - 1];
      c[i] = c[i] - t * c[i - 1];
    }
    c[nm1] = c[nm1] / b[nm1];
    for (let i = nm1 - 1; i >= 0; i--) c[i] = (c[i] - d[i] * c[i + 1]) / b[i];
    b[nm1] = (y[nm1] - y[nm1 - 1]) / d[nm1 - 1] + d[nm1 - 1] * (c[nm1 - 1] + 2 * c[nm1]);
    for (let i = 0; i < nm1; i++) {
      b[i] = (y[i + 1] - y[i]) / d[i] - d[i] * (c[i + 1] + 2 * c[i]);
      d[i] = (c[i + 1] - c[i]) / d[i];
      c[i] = 3 * c[i];
    }
    c[nm1] = 3 * c[nm1];
    d[nm1] = d[nm1 - 1];
  }
  private seg(q: number): number {
    const x = this.x; let lo = 0, hi = x.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (q < x[m]) hi = m; else lo = m; }
    return lo;
  }
  value(q: number): number {
    const x = this.x, n = x.length;
    if (n === 1) return this.y[0];
    if (q < x[0]) return this.y[0] + this.b[0] * (q - x[0]);
    if (q > x[n - 1]) return this.y[n - 1] + this.b[n - 1] * (q - x[n - 1]);
    const i = this.seg(q), dx = q - x[i];
    return this.y[i] + dx * (this.b[i] + dx * (this.c[i] + dx * this.d[i]));
  }
}
