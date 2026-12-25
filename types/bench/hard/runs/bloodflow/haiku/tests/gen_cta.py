# CTA-like phantom: vessel tree (known centrelines and radii) + partial-volume blur + noise +
# a bone cylinder and bone blob within a few voxels of the vessels. Writes a volume (float32 HU,
# i fastest), the extract input, and the truth (centrelines, radii, outlets).
# Usage: gen_cta.py <seed> <depth> <outprefix> [voxel_mm] [bone_hu] [noise]
import json, sys, os, math
import numpy as np
from scipy.ndimage import gaussian_filter
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_tree import make_tree

seed = int(sys.argv[1]); depth = int(sys.argv[2]); prefix = os.path.abspath(sys.argv[3])
vox = float(sys.argv[4]) if len(sys.argv) > 4 else 0.7
bone_hu = float(sys.argv[5]) if len(sys.argv) > 5 else 900.0
noise = float(sys.argv[6]) if len(sys.argv) > 6 else 20.0
tree = make_tree(seed, depth=depth)
nodes = np.array(tree["nodes"], float)
segs = tree["segments"]
margin = 10.0
lo = nodes.min(axis=0) - margin; hi = nodes.max(axis=0) + margin
dims = np.ceil((hi - lo) / vox).astype(int) + 1
origin = lo
M = np.diag([vox, vox, vox, 1.0]); M[:3, 3] = origin
# coordinates of voxel centres (RAS)
ii, jj, kk = np.meshgrid(np.arange(dims[0]), np.arange(dims[1]), np.arange(dims[2]), indexing="ij")
P = np.stack([ii, jj, kk], -1).reshape(-1, 3) * vox + origin
dmin = np.full(P.shape[0], np.inf); rad_at = np.zeros(P.shape[0])
for s in segs:
    A = nodes[s["a"]]; B = nodes[s["b"]]
    AB = B - A; L2 = AB @ AB
    t = np.clip(((P - A) @ AB) / L2, 0, 1)
    proj = A + t[:, None] * AB
    d = np.linalg.norm(P - proj, axis=1)
    better = d < dmin
    dmin = np.where(better, d, dmin)
    rad_at = np.where(better, s["radius"], rad_at)
# bone: cylinder parallel to a random segment, offset so that its surface is ~1.5 voxel from the vessel wall
rng = np.random.default_rng(seed + 7)
bone = np.zeros(P.shape[0], bool)
cand = [s for s in segs if s["radius"] > 1.2]
s = cand[rng.integers(len(cand))]
A = nodes[s["a"]]; B = nodes[s["b"]]; AB = (B - A) / np.linalg.norm(B - A)
perp = np.cross(AB, [1.0, 0.3, 0.2]); perp /= np.linalg.norm(perp)
bone_r = 1.6
centre_off = s["radius"] + 1.5 * vox + bone_r
bc = (A + B) / 2 + perp * centre_off
Q = P - bc
along = Q @ AB
radial = np.linalg.norm(Q - along[:, None] * AB, axis=1)
bone |= (radial < bone_r) & (np.abs(along) < np.linalg.norm(B - A) / 2)
# bone blob touching the inlet region
inlet = nodes[tree["inlet"]]
blob_c = inlet + np.array([4.0, 0.0, 2.0])
bone |= np.linalg.norm(P - blob_c, axis=1) < 3.0
vessel_fv = np.clip((rad_at - dmin) / vox + 0.5, 0, 1)
img = np.full(P.shape[0], 40.0)
img += (380.0 - 40.0) * vessel_fv * (~bone)
img[bone] = bone_hu
img = img.reshape(dims)
img = gaussian_filter(img, sigma=0.6)
img += rng.normal(0, noise, img.shape)
arr = img.transpose(2, 1, 0).astype("<f4")   # i fastest on disk
arr.tofile(prefix + ".hu.f32")
Mlist = M.tolist()
seed_ras = (inlet + np.array([0.0, 0.0, 3.0])).tolist()   # 3 mm into the inlet stem
vol = {"raw": prefix + ".hu.f32", "dtype": "float32", "dims": dims.tolist(), "ijkToRAS": Mlist}
json.dump({"volume": vol, "seed": seed_ras}, open(prefix + ".extract_in.json", "w"))
# truth
cl = []
for s in segs:
    A = nodes[s["a"]]; B = nodes[s["b"]]
    n = max(2, int(np.linalg.norm(B - A) / 0.2))
    for t in np.linspace(0, 1, n):
        cl.append((A + t * (B - A)).tolist())
outl = [nodes[n].tolist() for n in tree["outlets"]]
json.dump({"centreline": cl, "outlets": outl, "inlet": inlet.tolist(), "seed": seed_ras,
           "segments": [{"a": s["a"], "b": s["b"], "radius": s["radius"], "length": s["length"]} for s in segs],
           "nodes": nodes.tolist(), "tree_inlet": tree["inlet"], "tree_outlets": tree["outlets"]},
          open(prefix + ".truth.json", "w"))
print("dims", dims.tolist(), "vox", vox, "outlets", len(outl), "segments", len(segs), "bone voxels", int(bone.sum()))
