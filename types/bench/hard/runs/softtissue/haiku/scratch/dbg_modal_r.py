import numpy as np
r=np.load('/Users/pieper/slicer/SlicerLive/types/bench/hard/runs/softtissue/haiku/scratch/r.npy')
dt=4.309e-06*1.0
print("n", len(r), "min", r.min(), "max", r.max())
idx=np.nonzero((r[:-1]<0)&(r[1:]>=0))[0]
print("upward crossings (steps):", idx[:12])
print("diffs (steps):", np.diff(idx)[:12])
print("first 10 samples:", r[:10])
