#!/usr/bin/env python3
"""Build colorize-volume demo data from a NRRD volume plus a Slicer .seg.nrrd segmentation —
in particular from any MorphoDepot repository.

    python3 prep_nrrd.py --morphodepot MorphoDepot/mus-musculus-E15            # -> data/mus-musculus-E15/
    python3 prep_nrrd.py --volume scan.nrrd --seg scan.seg.nrrd --out data/myscan
    deno run -A serve.ts 8778     # http://localhost:8778/colorize.html?data=data/mus-musculus-E15/

--morphodepot reads the repo's `source_volume` pointer and `baseline.seg.nrrd` (override with
--seg), and fills the manifest's title, credits, licence and DOI from MorphoDepotAccession.json
and the README. --volume/--seg take URLs or local paths; a plain labelmap NRRD works as --seg too
(names and colours are then generated).

Writes exactly what prep.py writes — data/blobs/{ct,labels}.zarr + data/colorize.json — so the
published page needs NO rebuild: host the output directory anywhere static and CORS-enabled
(a GitHub Pages site, the JS2 bucket, ...) and open colorize.html?data=<that url>/.

What happens to the data:
  * the segmentation is resampled (nearest neighbour) onto the volume's grid, so a .seg.nrrd
    with a cropped extent or a different spacing lands where it belongs; exactly-matching grids
    take a fast path. Multi-layer (4-D) segmentations are flattened, lower layers winning.
  * both are cropped to the specimen (labels plus everything clearly above background; --crop
    labels|specimen|none) and downsampled by an integer factor (--down, default: auto, the
    smallest factor under ~64 M voxels — the published NLST demo is 55 M). Scalars by box mean,
    labels by majority vote so thin structures survive.
  * volume-rendering presets: MorphoDepot scans are not in Hounsfield units, so the manifest
    points the page at Murat Maga's SlicerMorph presets (diceCT_16, Bat-8bit, Skin, ...), which
    the page stretches onto the volume's observed range. --presets ct keeps Slicer's CT presets
    for a scan that IS in HU.
  * groups: one slider per structure, except that "left X" / "right X" share a slider. Hand-curate
    with --groups groups.json:  {"Brain": ["pons", "midbrain"], "Skin": {"segments": [...], "opacity": 0.2}}
"""
import argparse, gzip, json, os, re, sys, urllib.request
import numpy as np
from prep_common import (ZARR_DTYPE, write_zarr, crop_to_labels, crop_to_content,
                         downsample_scalar, downsample_labels, auto_down)

NRRD_TYPES = {
    "signed char": "int8", "int8": "int8", "int8_t": "int8",
    "uchar": "uint8", "unsigned char": "uint8", "uint8": "uint8", "uint8_t": "uint8",
    "short": "int16", "short int": "int16", "signed short": "int16", "signed short int": "int16",
    "int16": "int16", "int16_t": "int16",
    "ushort": "uint16", "unsigned short": "uint16", "unsigned short int": "uint16",
    "uint16": "uint16", "uint16_t": "uint16",
    "int": "int32", "signed int": "int32", "int32": "int32", "int32_t": "int32",
    "uint": "uint32", "unsigned int": "uint32", "uint32": "uint32", "uint32_t": "uint32",
    "float": "float32", "double": "float64",
}
VP_NAMES = ["diceCT_16", "Bat-8bit", "Skin", "Skin_and_Skel", "CT-Chest-Contrast-Enhanced"]
LICENSE_URLS = {
    "by": "https://creativecommons.org/licenses/by/4.0/",
    "by-nc": "https://creativecommons.org/licenses/by-nc/4.0/",
    "by-sa": "https://creativecommons.org/licenses/by-sa/4.0/",
    "by-nc-sa": "https://creativecommons.org/licenses/by-nc-sa/4.0/",
    "cc0": "https://creativecommons.org/publicdomain/zero/1.0/",
}


# ---------------------------------------------------------------- fetching
def fetch_bytes(src, what="file"):
    if re.match(r"^https?://", src):
        print(f"  fetching {what}: {src}")
        with urllib.request.urlopen(src) as r:
            total = int(r.headers.get("content-length") or 0)
            chunks, got = [], 0
            while True:
                b = r.read(1 << 22)
                if not b:
                    break
                chunks.append(b); got += len(b)
                if total:
                    print(f"\r    {got/1048576:.0f} / {total/1048576:.0f} MB", end="", flush=True)
            print()
        data = b"".join(chunks)
    else:
        data = open(src, "rb").read()
    if data.startswith(b"version https://git-lfs"):
        raise SystemExit(f"{src} is a git-lfs pointer; use the media.githubusercontent.com URL instead")
    return data


def fetch_text(url, optional=False):
    try:
        return urllib.request.urlopen(url).read().decode("utf-8")
    except Exception as e:                       # noqa: BLE001
        if optional:
            return ""
        raise SystemExit(f"cannot fetch {url}: {e}")


# ---------------------------------------------------------------- NRRD
def parse_nrrd(buf):
    """-> (fields, keyvalues, array). Standard fields are lower-cased; `key:=value` pairs (the
    Segment%d_* metadata Slicer writes) keep their case. The array is C-ordered with the NRRD's
    first (fastest) axis last: a 3-D volume comes back (nz, ny, nx), a 4-D one (nz, ny, nx, L)."""
    end = buf.find(b"\n\n")
    end_crlf = buf.find(b"\r\n\r\n")
    if end_crlf >= 0 and (end < 0 or end_crlf < end):
        end, skip = end_crlf, 4
    else:
        skip = 2
    if end < 0:
        raise SystemExit("NRRD: no header terminator")
    header = buf[:end].decode("latin1").replace("\r", "")
    lines = header.split("\n")
    if not lines[0].startswith("NRRD"):
        raise SystemExit("NRRD: bad magic")
    fields, kv = {}, {}
    for ln in lines[1:]:
        if not ln or ln.startswith("#"):
            continue
        if ":=" in ln:
            k, v = ln.split(":=", 1); kv[k.strip()] = v.strip()
        elif ":" in ln:
            k, v = ln.split(":", 1); fields[k.strip().lower()] = v.strip()
    t = fields.get("type", "").lower()
    if t not in NRRD_TYPES:
        raise SystemExit(f"NRRD: unsupported type {t!r}")
    dt = np.dtype(NRRD_TYPES[t])
    if fields.get("endian", "little").lower() == "big":
        dt = dt.newbyteorder(">")
    sizes = [int(x) for x in fields["sizes"].split()]
    enc = fields.get("encoding", "raw").lower()
    data = buf[end + skip:]
    if enc in ("gzip", "gz"):
        data = gzip.decompress(data)
    elif enc != "raw":
        raise SystemExit(f"NRRD: unsupported encoding {enc!r} (raw/gzip only)")
    n = int(np.prod(sizes))
    if len(data) < n * dt.itemsize:
        raise SystemExit(f"NRRD: short data ({len(data)} < {n * dt.itemsize})")
    arr = np.frombuffer(data, dt, n).reshape(sizes[::-1])
    return fields, kv, arr


def nrrd_ijk_to_ras(fields):
    """4x4 from `space directions` + `space origin`; NRRD space is LPS unless it says RAS."""
    toks = re.findall(r"none|\(([^)]*)\)", fields.get("space directions", ""))
    dirs = [[float(x) for x in t.split(",")] for t in toks if t]      # skip `none` (list axes)
    if len(dirs) != 3:
        raise SystemExit(f"NRRD: need 3 domain axes, got space directions = {fields.get('space directions')!r}")
    org = [float(x) for x in re.search(r"\(([^)]*)\)", fields.get("space origin", "(0,0,0)")).group(1).split(",")]
    m = np.eye(4)
    for c in range(3):
        m[:3, c] = dirs[c]
    m[:3, 3] = org
    space = fields.get("space", "left-posterior-superior").lower()
    if not space.startswith("right"):
        m[0, :] *= -1        # LPS -> RAS
        m[1, :] *= -1
    return m


def domain_shape(fields, arr):
    """Drop a `list` axis (4-D .seg.nrrd) so the geometry describes the 3 domain axes."""
    kinds = fields.get("kinds", "").split()
    if arr.ndim == 4:
        if kinds and kinds[0] != "list" and kinds[-1] == "list":
            arr = np.moveaxis(arr, 0, -1)       # list axis slowest -> put it last either way
        return arr
    return arr


# ---------------------------------------------------------------- segments
def read_segments(kv, seg):
    """Segment metadata from the .seg.nrrd header, or synthesised for a plain labelmap.
    Returns a list of dicts {name, color(0..255), label, layer} in header order."""
    by_idx = {}
    for k, v in kv.items():
        m = re.match(r"^Segment(\d+)_(\w+)$", k)
        if m:
            by_idx.setdefault(int(m.group(1)), {})[m.group(2)] = v
    segs = []
    if by_idx:
        for i in sorted(by_idx):
            d = by_idx[i]
            col = d.get("Color")
            color = [int(round(float(c) * 255)) for c in col.split()] if col else auto_color(i)
            segs.append({"name": re.sub(r"\s+", " ", d.get("Name", f"Segment {i + 1}")).strip(),
                         "color": color[:3], "label": int(d.get("LabelValue", i + 1)),
                         "layer": int(d.get("Layer", 0))})
    else:
        present = [int(v) for v in np.unique(seg) if v]
        segs = [{"name": f"Label {v}", "color": auto_color(i), "label": v, "layer": 0}
                for i, v in enumerate(present)]
    return segs


def auto_color(i):
    """Distinct hues by the golden angle, at full saturation and 85% value."""
    h = (i * 0.618033988749895) % 1.0
    r, g, b = _hsv(h, 0.65, 0.9)
    return [int(r * 255), int(g * 255), int(b * 255)]


def _hsv(h, s, v):
    i = int(h * 6); f = h * 6 - i
    p, q, t = v * (1 - s), v * (1 - f * s), v * (1 - (1 - f) * s)
    return [(v, t, p), (q, v, p), (p, v, t), (p, q, v), (t, p, v), (v, p, q)][i % 6]


def flatten_layers(seg, segs):
    """One uint8 label volume from a (possibly multi-layer) segmentation. Label values are unique
    only within a layer, so segments are renumbered 1..N in header order unless the single layer
    already uses distinct values that fit in a byte. Overlaps: the lower layer wins."""
    layers = seg.shape[3] if seg.ndim == 4 else 1
    labels = [s["label"] for s in segs]
    if layers == 1 and len(set(labels)) == len(labels) and max(labels) <= 255 and min(labels) >= 1:
        vol = seg[..., 0] if seg.ndim == 4 else seg
        return np.ascontiguousarray(vol).astype(np.uint8, copy=False), segs
    print(f"  renumbering {len(segs)} segments across {layers} layer(s)")
    out = np.zeros(seg.shape[:3], np.uint8)
    renum = []
    for n, s in enumerate(sorted(segs, key=lambda s: s["layer"]), start=1):
        lay = seg[..., s["layer"]] if seg.ndim == 4 else seg
        m = (lay == s["label"]) & (out == 0)
        out[m] = n
        renum.append({**s, "label": n})
    return out, renum


def labels_on_grid(seg, seg_m, shape, vol_m):
    """Nearest-neighbour resample of the label volume onto the scalar volume's grid, slice by
    slice (bounded memory). Identical grids are returned as-is."""
    if seg.shape == tuple(shape) and np.allclose(seg_m, vol_m, atol=1e-4):
        return seg
    T = np.linalg.inv(seg_m) @ vol_m           # volume ijk -> segmentation ijk
    nz, ny, nx = shape
    sz, sy, sx = seg.shape
    off = T[:3, 3]
    print(f"  resampling labels {sx}x{sy}x{sz} -> {nx}x{ny}x{nz} (offset {np.round(off, 2)}, "
          f"scale {np.round(np.abs(np.diag(T)[:3]), 3)})")
    out = np.zeros(shape, np.uint8)
    jj, ii = np.mgrid[0:ny, 0:nx]
    for k in range(nz):
        si = np.rint(T[0, 0] * ii + T[0, 1] * jj + T[0, 2] * k + T[0, 3]).astype(np.int64)
        sj = np.rint(T[1, 0] * ii + T[1, 1] * jj + T[1, 2] * k + T[1, 3]).astype(np.int64)
        sk = np.rint(T[2, 0] * ii + T[2, 1] * jj + T[2, 2] * k + T[2, 3]).astype(np.int64)
        ok = (si >= 0) & (si < sx) & (sj >= 0) & (sj < sy) & (sk >= 0) & (sk < sz)
        out[k][ok] = seg[sk[ok], sj[ok], si[ok]]
    return out


def make_groups(segs, spec):
    """spec: None -> left/right pairs share a slider, everything else is its own group;
    or a dict {group: [names] | {"segments": [names], "opacity": o}} — unlisted -> "Other"."""
    key = lambda n: re.sub(r"\s+", " ", n).strip().lower()
    by_name = {}
    for s in segs:
        by_name.setdefault(key(s["name"]), []).append(s["label"])
    groups = []
    if spec:
        used = set()
        for gname, g in spec.items():
            names = g["segments"] if isinstance(g, dict) else g
            nums = []
            for n in names:
                if key(n) not in by_name:
                    print(f"  WARNING groups.json: no segment named {n!r}")
                    continue
                nums += by_name[key(n)]; used.add(key(n))
            entry = {"name": gname, "segments": nums}
            if isinstance(g, dict) and "opacity" in g:
                entry["opacity"] = float(g["opacity"])
            groups.append(entry)
        rest = [n for k, v in by_name.items() if k not in used for n in v]
        if rest:
            groups.append({"name": "Other", "segments": rest})
        return groups
    order, acc = [], {}
    for s in segs:
        n = re.sub(r"\s+", " ", s["name"]).strip()
        m = re.match(r"^(left|right)\s+(.+)$", n, re.I) or re.match(r"^(.+?)\s*[,(]\s*(left|right)\s*\)?$", n, re.I)
        if m:
            base = m.group(2) if m.group(1).lower() in ("left", "right") else m.group(1)
        else:
            base = n
        k = base.lower()
        if k not in acc:
            acc[k] = {"name": base[:1].upper() + base[1:], "segments": []}; order.append(k)
        acc[k]["segments"].append(s["label"])
    return [acc[k] for k in order]


# ---------------------------------------------------------------- MorphoDepot
def resolve_morphodepot(repo, ref, seg_name):
    raw = f"https://raw.githubusercontent.com/{repo}/{ref}/"
    media = f"https://media.githubusercontent.com/media/{repo}/{ref}/"
    vol_url = fetch_text(raw + "source_volume").strip().splitlines()[0].strip()
    seg_url = raw + seg_name
    head = fetch_text(seg_url, optional=True)[:64]
    if head.startswith("version https://git-lfs"):
        seg_url = media + seg_name
    acc = json.loads(fetch_text(raw + "MorphoDepotAccession.json", optional=True) or "{}")
    readme = fetch_text(raw + "README.md", optional=True)

    def ans(k):
        v = acc.get(k)
        return v[1] if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str) else v
    species = ans("species") or ""
    modality = ans("modality") or ""
    modality = {"Micro CT (or synchrotron)": "micro-CT"}.get(modality, modality)
    stage = ans("developmentalStage") or ""
    lic = ans("license") or ""
    lic_short = (re.match(r"^(CC[^(]*?)\s*(\(|$)", lic).group(1).strip() if lic.startswith("CC") else lic)
    lic_key = re.sub(r"^cc\s*", "", lic_short.lower()).replace(" 4.0", "").replace(" ", "-")
    doi = re.search(r"doi\.org/(10\.5281/zenodo\.\d+)", readme)
    short = repo.split("/")[-1]
    src = {"repo": repo, "ref": ref, "volume": vol_url, "segmentation": seg_url,
           "species": species, "modality": modality, "stage": stage, "license": lic_short}
    if doi:
        src["doi"] = doi.group(1)
    credits = [{"label": f"MorphoDepot · {repo}", "url": f"https://github.com/{repo}"}]
    if doi:
        credits.append({"label": f"doi {doi.group(1)}", "url": f"https://doi.org/{doi.group(1)}"})
    if lic_short:
        credits.append({"label": lic_short, "url": LICENSE_URLS.get(lic_key, "")})
    sub = ", ".join(x for x in [species, stage.split("(")[0].strip().lower() if stage else "", modality] if x)
    return vol_url, seg_url, {"name": short, "title": short, "subtitle": sub, "source": src, "credits": credits}


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--morphodepot", metavar="OWNER/REPO", help="a MorphoDepot repository")
    ap.add_argument("--ref", default="main", help="branch/tag of the MorphoDepot repo")
    ap.add_argument("--volume", help="scalar NRRD (URL or path)")
    ap.add_argument("--seg", help=".seg.nrrd / labelmap NRRD (URL or path); MorphoDepot default: baseline.seg.nrrd")
    ap.add_argument("--down", default="auto", help="integer downsample factor, or auto (default)")
    ap.add_argument("--crop", choices=["specimen", "labels", "none"], default="specimen",
                    help="crop to the specimen (labels + above-background scalars), to the labels only, or not at all")
    ap.add_argument("--groups", help="groups.json — see the module docstring")
    ap.add_argument("--presets", choices=["vp", "ct"], default="vp", help="SlicerMorph presets (vp) or Slicer CT/HU presets (ct)")
    ap.add_argument("--preset", help="preset shown first (default: diceCT_16 / CT-Soft-Tissue)")
    ap.add_argument("--range", nargs=2, type=float, metavar=("LO", "HI"), help="scalar range the presets span (default: observed min/max)")
    ap.add_argument("--context", type=float, help="starting opacity of the unlabelled body, 0..1 (default 0.5 for vp presets, 0.12 for ct)")
    ap.add_argument("--view", default="anterior", choices=["anterior", "posterior", "left", "right", "superior", "inferior"], help="which side the 3D camera starts on")
    ap.add_argument("--title"); ap.add_argument("--subtitle")
    ap.add_argument("--out", help="output dir (default data/<name>)")
    a = ap.parse_args()

    meta = {"name": None, "title": None, "subtitle": None, "source": {}, "credits": []}
    if a.morphodepot:
        vol_src, seg_src, meta = resolve_morphodepot(a.morphodepot, a.ref, a.seg or "baseline.seg.nrrd")
        if a.seg and re.match(r"^https?://|/", a.seg):
            seg_src = a.seg
        if a.volume:
            vol_src = a.volume
    elif a.volume and a.seg:
        vol_src, seg_src = a.volume, a.seg
        meta["name"] = re.sub(r"\.nrrd$|\.nhdr$", "", os.path.basename(vol_src))
        meta["source"] = {"volume": vol_src, "segmentation": seg_src}
    else:
        ap.error("need --morphodepot OWNER/REPO, or --volume and --seg")
    if a.title:
        meta["title"] = a.title
    if a.subtitle:
        meta["subtitle"] = a.subtitle
    meta["title"] = meta["title"] or meta["name"]
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", meta["name"])

    # ---- volume
    vf, _, vol = parse_nrrd(fetch_bytes(vol_src, "volume"))
    if vol.ndim != 3:
        raise SystemExit(f"volume must be 3-D, got sizes {vf.get('sizes')}")
    vol_m = nrrd_ijk_to_ras(vf)
    sp = np.linalg.norm(vol_m[:3, :3], axis=0)
    print(f"volume {vol.shape[2]}x{vol.shape[1]}x{vol.shape[0]} {vol.dtype} spacing {np.round(sp, 4)} mm")

    # ---- segmentation
    sf, skv, seg = parse_nrrd(fetch_bytes(seg_src, "segmentation"))
    seg = domain_shape(sf, seg)
    seg_m = nrrd_ijk_to_ras(sf)
    segs = read_segments(skv, seg)
    lab, segs = flatten_layers(seg, segs)
    del seg
    print(f"segmentation {lab.shape[2]}x{lab.shape[1]}x{lab.shape[0]}: {len(segs)} segments")
    lab = labels_on_grid(lab, seg_m, vol.shape, vol_m)
    m = vol_m

    # ---- crop, downsample
    if a.crop != "none":
        vol, lab, m = (crop_to_labels if a.crop == "labels" else crop_to_content)(vol, lab, m)
        print(f"cropped to the {a.crop}: {vol.shape[2]}x{vol.shape[1]}x{vol.shape[0]} ({vol.size/1e6:.0f} M voxels)")
    D = auto_down(vol.shape) if a.down == "auto" else int(a.down)
    if D > 1:
        if a.down == "auto":
            print(f"  (auto --down {D}; pass --down 1 for the full {vol.size/1e6:.0f} M voxels, if the GPU has room)")
        vol, lab = downsample_scalar(vol, D), downsample_labels(lab, D)
        m = m @ np.diag([D, D, D, 1.0])
        print(f"downsampled x{D} -> {vol.shape[2]}x{vol.shape[1]}x{vol.shape[0]} ({vol.size/1e6:.0f} M voxels)")

    # ---- sanity: labelled tissue should be brighter than the unlabelled background in a stained scan
    inside, outside = vol[lab > 0], vol[lab == 0]
    print(f"mean intensity inside labels {inside.mean():.1f}, outside {outside.mean():.1f} "
          f"({'ok' if inside.mean() > outside.mean() else 'CHECK ALIGNMENT: labelled voxels are darker than background'})")

    # ---- write
    if vol.dtype.name not in ZARR_DTYPE:
        vol = vol.astype(np.float32)
    lo, hi = (float(vol.min()), float(vol.max())) if a.range is None else (a.range[0], a.range[1])
    os.makedirs(out, exist_ok=True)
    ct_desc = write_zarr(out, "ct", vol, ZARR_DTYPE[vol.dtype.name])
    lab_desc = write_zarr(out, "labels", lab, "|u1")

    counts = np.bincount(lab.ravel(), minlength=256)
    present = {s["label"] for s in segs if counts[s["label"]]}
    for s in segs:
        if s["label"] not in present:
            print(f"  dropping empty segment {s['name']!r}")
    segs = [s for s in segs if s["label"] in present]
    groups = make_groups(segs, json.load(open(a.groups)) if a.groups else None)
    groups = [g for g in groups if g["segments"]]
    extent = float(max(np.linalg.norm(m[:3, c]) * n for c, n in zip(range(3), vol.shape[::-1])))
    default_preset = a.preset or ("diceCT_16" if a.presets == "vp" else "CT-Soft-Tissue")
    manifest = {
        "title": meta["title"],
        "subtitle": meta["subtitle"] or f"{len(segs)} segments",
        "source": meta["source"],
        "credits": meta["credits"],
        "ijkToRAS": [float(v) for v in m.flatten()],
        "clim": [lo, hi], "range": [lo, hi],
        "windowLevel": [hi - lo, (hi + lo) / 2],
        "presets": {"family": a.presets, "default": default_preset,
                    **({"names": VP_NAMES} if a.presets == "vp" else {})},
        # opacity sliders are "per this many mm of tissue": ~1/35 of the specimen's longest side,
        # which is the 10 mm the 370 mm NLST demo uses (a 19 mm embryo gets ~0.5 mm)
        "opacityUnitMm": round(extent / 35, 4),
        "contextOpacity": a.context if a.context is not None else (0.5 if a.presets == "vp" else 0.12),
        "view": a.view,
        "ct": ct_desc, "labels": lab_desc,
        "segments": [{"num": s["label"], "name": s["name"], "color": s["color"]} for s in segs],
        "groups": groups,
    }
    with open(os.path.join(out, "colorize.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    total = (ct_desc["bytes"] + lab_desc["bytes"]) / 1048576
    print(f"wrote {out}/colorize.json — {len(segs)} segments in {len(groups)} groups, {total:.1f} MB of blobs")
    print(f"serve with:  deno run -A serve.ts 8778   ->  http://localhost:8778/colorize.html?data={os.path.relpath(out, os.path.dirname(os.path.abspath(__file__)))}/")


if __name__ == "__main__":
    main()
