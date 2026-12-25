// Volume I/O for the raw volume convention: {raw, dtype, dims, ijkToRAS}, little-endian, i fastest.
export interface Volume { dims: [number, number, number]; ijkToRAS: number[][]; data: Float32Array | Uint8Array; }

export function readVolume(v: { raw: string; dtype: string; dims: number[]; ijkToRAS: number[][] }): Volume {
  const buf = Deno.readFileSync(v.raw);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const data = v.dtype === "uint8" ? new Uint8Array(ab) : v.dtype === "float32" ? new Float32Array(ab) : null;
  if (!data) throw new Error(`unsupported dtype ${v.dtype}`);
  const dims = [v.dims[0], v.dims[1], v.dims[2]] as [number, number, number];
  if (data.length !== dims[0] * dims[1] * dims[2]) throw new Error(`${v.raw}: size ${data.length} != dims`);
  return { dims, ijkToRAS: v.ijkToRAS, data };
}

export function writeFloat32(path: string, data: Float32Array): void {
  Deno.writeFileSync(path, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
}

/** Map RAS millimetres to continuous IJK (inverse of the 4x4 ijkToRAS, row-major). */
export function rasToIjk(m: number[][], p: number[]): number[] {
  // invert the affine part
  const a = m.map((r) => r.slice());
  const A = [[a[0][0], a[0][1], a[0][2]], [a[1][0], a[1][1], a[1][2]], [a[2][0], a[2][1], a[2][2]]];
  const t = [a[0][3], a[1][3], a[2][3]];
  const det = A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) - A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) + A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
  const inv = [
    [(A[1][1] * A[2][2] - A[1][2] * A[2][1]) / det, (A[0][2] * A[2][1] - A[0][1] * A[2][2]) / det, (A[0][1] * A[1][2] - A[0][2] * A[1][1]) / det],
    [(A[1][2] * A[2][0] - A[1][0] * A[2][2]) / det, (A[0][0] * A[2][2] - A[0][2] * A[2][0]) / det, (A[0][2] * A[1][0] - A[0][0] * A[1][2]) / det],
    [(A[1][0] * A[2][1] - A[1][1] * A[2][0]) / det, (A[0][1] * A[2][0] - A[0][0] * A[2][1]) / det, (A[0][0] * A[1][1] - A[0][1] * A[1][0]) / det],
  ];
  const d = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
  return [0, 1, 2].map((i) => inv[i][0] * d[0] + inv[i][1] * d[1] + inv[i][2] * d[2]);
}

/** IJK to RAS for a 4x4 row-major matrix. */
export function ijkToRas(m: number[][], ijk: number[]): number[] {
  return [0, 1, 2].map((r) => m[r][0] * ijk[0] + m[r][1] * ijk[1] + m[r][2] * ijk[2] + m[r][3]);
}
