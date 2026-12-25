"""Pieces shared by the colorize-demo data preps (prep.py for IDC DICOM, prep_nrrd.py for NRRD /
MorphoDepot): the chunked deflate zarr writer the page streams, the labelled-bbox crop, and
memory-bounded downsampling — box mean for the scalars, majority vote for the labels so thin
structures (ribs, embryonic vessels) survive a 2x or 3x reduction instead of being sampled away."""
import os
import zlib
import numpy as np

CHUNK = 64
ZARR_DTYPE = {"uint8": "|u1", "int8": "|i1", "uint16": "<u2", "int16": "<i2", "float32": "<f4"}


def write_zarr(outdir, name, vol, dtype):
    """Positional chunk layout blobs/<name>.zarr/0/k.j.i, each a zlib-compressed CHUNK^3 block
    (zero-padded at the edges), which is what render/zarr.ts's fetchZarrVolume inflates."""
    nz, ny, nx = vol.shape
    grid = [-(-nz // CHUNK), -(-ny // CHUNK), -(-nx // CHUNK)]
    d = os.path.join(outdir, "blobs", f"{name}.zarr", "0")
    os.makedirs(d, exist_ok=True)
    written = 0
    for kk in range(grid[0]):
        for jj in range(grid[1]):
            for ii in range(grid[2]):
                c = np.zeros((CHUNK, CHUNK, CHUNK), vol.dtype)
                z0, y0, x0 = kk * CHUNK, jj * CHUNK, ii * CHUNK
                sub = vol[z0:z0 + CHUNK, y0:y0 + CHUNK, x0:x0 + CHUNK]
                c[:sub.shape[0], :sub.shape[1], :sub.shape[2]] = sub
                blob = zlib.compress(c.tobytes(), 6)
                open(os.path.join(d, f"{kk}.{jj}.{ii}"), "wb").write(blob)
                written += len(blob)
    print(f"  {name}: {nx}x{ny}x{nz} -> {grid[0]*grid[1]*grid[2]} chunks, {written/1048576:.1f} MB")
    return {"dir": f"{name}.zarr", "dataset": "0", "shape": [nz, ny, nx],
            "chunks": [CHUNK] * 3, "chunkGrid": grid, "dtype": dtype, "bytes": written}


def crop_to_labels(vol, lab, m, pad=4):
    """Crop both volumes to the labelled bounding box (+pad voxels) and shift the ijk->RAS
    matrix accordingly. A scan's air margin is often a third of the voxels and renders nothing."""
    zs, ys, xs = np.where(lab > 0)
    if not len(zs):
        return vol, lab, m
    x0, x1 = max(0, xs.min() - pad), min(vol.shape[2], xs.max() + 1 + pad)
    y0, y1 = max(0, ys.min() - pad), min(vol.shape[1], ys.max() + 1 + pad)
    z0, z1 = max(0, zs.min() - pad), min(vol.shape[0], zs.max() + 1 + pad)
    vol, lab = vol[z0:z1, y0:y1, x0:x1], lab[z0:z1, y0:y1, x0:x1]
    m = m @ np.array([[1, 0, 0, x0], [0, 1, 0, y0], [0, 0, 1, z0], [0, 0, 0, 1]], float)
    return vol, lab, m


def downsample_scalar(vol, D, zstep=16):
    """Box mean over DxDxD blocks (which also denoises). Processed in z-slabs so the float
    intermediate never exceeds a few hundred MB, whatever the input size."""
    if D == 1:
        return vol
    nz, ny, nx = (s // D * D for s in vol.shape)
    oz, oy, ox = nz // D, ny // D, nx // D
    out = np.empty((oz, oy, ox), vol.dtype)
    integer = np.issubdtype(vol.dtype, np.integer)
    for z in range(0, oz, zstep):
        bz = min(zstep, oz - z)
        blk = vol[z * D:(z + bz) * D, :ny, :nx].reshape(bz, D, oy, D, ox, D)
        mean = blk.astype(np.float32).mean(axis=(1, 3, 5))
        out[z:z + bz] = np.rint(mean).astype(vol.dtype) if integer else mean.astype(vol.dtype)
    return out


def _block_mode(b):
    """Per row of b (N x K, integer labels): the most frequent NON-ZERO label, or 0 when the row
    is all background. Fully vectorised: sort each row, measure run lengths, take the longest."""
    N, K = b.shape
    res = np.zeros(N, np.uint8)
    rows = np.nonzero((b > 0).any(axis=1))[0]
    if not len(rows):
        return res
    s = b[rows].astype(np.int16)
    s[s == 0] = 256                       # park background above every real label in the sort
    s.sort(axis=1)
    change = np.ones(s.shape, bool)
    change[:, 1:] = s[:, 1:] != s[:, :-1]
    idx = np.arange(K)
    start = np.maximum.accumulate(np.where(change, idx, 0), axis=1)
    nxt = np.full(s.shape, K, np.int64)
    nxt[:, :-1] = np.where(change[:, 1:], idx[1:], K)
    end = np.minimum.accumulate(nxt[:, ::-1], axis=1)[:, ::-1]
    length = end - start
    length[s == 256] = 0                  # background never wins a row that has a label
    best = np.argmax(length, axis=1)
    res[rows] = s[np.arange(len(rows)), best]
    return res


def downsample_labels(lab, D, zstep=8):
    """Majority vote of the non-background labels in each DxDxD block (background only when the
    block holds no label at all), so one-voxel-thin structures are kept rather than sampled away."""
    if D == 1:
        return lab
    nz, ny, nx = (s // D * D for s in lab.shape)
    oz, oy, ox = nz // D, ny // D, nx // D
    out = np.zeros((oz, oy, ox), np.uint8)
    for z in range(0, oz, zstep):
        bz = min(zstep, oz - z)
        blk = lab[z * D:(z + bz) * D, :ny, :nx].reshape(bz, D, oy, D, ox, D)
        rows = blk.transpose(0, 2, 4, 1, 3, 5).reshape(-1, D ** 3)
        out[z:z + bz] = _block_mode(rows).reshape(bz, oy, ox)
    return out


def auto_down(shape, target_voxels=64_000_000):
    """Smallest integer factor that brings the volume under target_voxels (the published NLST demo
    is 55 M voxels and renders comfortably on a laptop GPU)."""
    D = 1
    while np.prod([s // D for s in shape]) > target_voxels:
        D += 1
    return D


def crop_to_content(vol, lab, m, pad=4, stride=4, frac=0.15):
    """Crop to the SPECIMEN, not just the labels: the box holding every labelled voxel and every
    scalar clearly above the background (bg + frac * (p99.9 - bg), bg = the outer shell's median),
    measured on a strided subsample. The unlabelled body is the context a colorize render is
    about; cropping to the labels alone would cut a MorphoDepot embryo off at its liver."""
    sub = vol[::stride, ::stride, ::stride]
    shell = np.concatenate([sub[0].ravel(), sub[-1].ravel(), sub[:, 0].ravel(), sub[:, -1].ravel(),
                            sub[:, :, 0].ravel(), sub[:, :, -1].ravel()])
    bg = float(np.median(shell))
    thr = bg + frac * (float(np.percentile(sub, 99.9)) - bg)
    keep = (sub > thr) | (lab[::stride, ::stride, ::stride] > 0)
    zs, ys, xs = np.where(keep)
    if not len(zs):
        return vol, lab, m
    lo = [max(0, int(v.min()) * stride - stride - pad) for v in (xs, ys, zs)]
    hi = [min(s, int(v.max()) * stride + stride + 1 + pad) for v, s in zip((xs, ys, zs), vol.shape[::-1])]
    x0, y0, z0 = lo
    x1, y1, z1 = hi
    print(f"  specimen threshold {thr:.1f} (background {bg:.1f})")
    vol, lab = vol[z0:z1, y0:y1, x0:x1], lab[z0:z1, y0:y1, x0:x1]
    m = m @ np.array([[1, 0, 0, x0], [0, 1, 0, y0], [0, 0, 1, z0], [0, 0, 0, 1]], float)
    return vol, lab, m
