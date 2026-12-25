# Prepare real OpenSim walking data for the demo page.
#   <venv>/bin/python prep.py <opensim-models checkout> <out dir>
# Reads the Gait2392 pipeline that ships with OpenSim (subject01, measured walking):
#   - the Computed Muscle Control result: a muscle-driven forward simulation that tracks the measured gait
#   - re-runs the Forward Dynamics tool here, in the installed OpenSim, from the CMC controls
# and writes, for every frame, the coordinates and muscle activations plus what OpenSim itself
# computes from them (body positions, marker positions, muscle-tendon lengths) as the reference
# the page checks the TypeScript engine against. Bone meshes are converted from .vtp to JSON.
import json, os, re, shutil, sys, tempfile
import numpy as np
import opensim as osim
osim.Logger.setLevelString("error")
models, out = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
P = f"{models}/Pipelines/Gait2392_Simbody"; MODEL = f"{P}/OutputReference/subject01_simbody_adjusted.osim"
os.makedirs(out, exist_ok=True); shutil.copy(MODEL, f"{out}/subject01_simbody_adjusted.osim")

def read_states(path):
    """A .sto file: header lines up to 'endheader', a line of column names, then rows (times may repeat)."""
    lines = open(path).read().splitlines(); h = next(i for i, l in enumerate(lines) if l.strip() == "endheader")
    assert not any("inDegrees=yes" in l for l in lines[:h]), "expected radians"
    labels = lines[h + 1].split("\t"); M = np.array([l.split() for l in lines[h + 2:] if l.strip()], float)
    return M[:, 0], [x.strip() for x in labels[1:]], M[:, 1:]

def sequence(path, fps, label, note):
    times, labels, M = read_states(path)
    m = osim.Model(MODEL); s = m.initSystem(); cs = m.getCoordinateSet()
    coords = [cs.get(i).getName() for i in range(cs.getSize())]; muscles = [m.getMuscles().get(i).getName() for i in range(m.getMuscles().getSize())]
    col = {n: i for i, n in enumerate(labels)}
    def find(names):   # states files name a column either "<name>" or a full path ending in the name
        for n in names:
            if n in col: return col[n]
        for n in names:
            for k, i in col.items():
                if k.endswith(n): return i
        return None
    ts = np.arange(np.ceil(times[0] * fps) / fps, times[-1] + 1e-9, 1 / fps)
    uniq = np.concatenate([[True], np.diff(times) > 0])
    def at(i): return np.interp(ts, times[uniq], M[uniq, i])
    q = {c: at(find([c, f"/{c}/value"])) for c in coords}
    act = {mu: np.clip(at(find([f"{mu}.activation", f"/forceset/{mu}/activation"])), 0, 1) for mu in muscles}
    ref = {"bodies": [], "markers": [], "muscles": []}
    bodies = [m.getBodySet().get(i).getName() for i in range(m.getBodySet().getSize())]; markers = [m.getMarkerSet().get(i).getName() for i in range(m.getMarkerSet().getSize())]
    for k in range(len(ts)):
        for c in coords: cs.get(c).setValue(s, float(q[c][k]), False)
        m.assemble(s); m.realizePosition(s)
        ref["bodies"].append([[m.getBodySet().get(b).getTransformInGround(s).p().get(j) for j in range(3)] for b in bodies])
        ref["markers"].append([[m.getMarkerSet().get(n).getLocationInGround(s).get(j) for j in range(3)] for n in markers])
        ref["muscles"].append([m.getMuscles().get(n).getLength(s) for n in muscles])
    r4 = lambda a: [round(float(x), 6) for x in a]
    return {"label": label, "note": note, "source": os.path.relpath(path, models), "fps": fps, "times": r4(ts),
            "coordinates": {c: [float(x) for x in q[c]] for c in coords}, "activations": {mu: [round(float(x), 4) for x in act[mu]] for mu in muscles},
            "reference": {"bodyNames": bodies, "markerNames": markers, "muscleNames": muscles, **ref}}

def forward():
    """Run OpenSim's Forward Dynamics tool on the pipeline, here and now."""
    work = tempfile.mkdtemp(); run = f"{work}/Gait2392_Simbody"; shutil.copytree(P, run); cwd = os.getcwd(); os.chdir(run)
    try:
        for f in os.listdir("OutputReference"):
            if f.endswith(".osim"): shutil.copy(f"OutputReference/{f}", f)
        if not os.path.exists("ResultsCMC"): shutil.copytree("OutputReference/ResultsCMC", "ResultsCMC")
        tool = osim.ForwardTool("subject01_Setup_Forward.xml"); tool.setResultsDir("ResultsForwardHere"); ok = tool.run()
        st = [f for f in os.listdir("ResultsForwardHere") if f.endswith("_states.sto")]
        dst = f"{out}/forward_here_states.sto"; shutil.copy(f"ResultsForwardHere/{st[0]}", dst); return dst, bool(ok)
    finally: os.chdir(cwd)

def vtp(path):
    src = open(path).read()
    def arr(name_re):
        mm = re.search(name_re + r'[^>]*>([^<]*)<', src, re.S); return np.array(mm.group(1).split(), float)
    pts = arr(r'<Points>\s*<DataArray'); conn = arr(r'<Polys>.*?Name="connectivity"').astype(int); offs = arr(r'<Polys>.*?Name="offsets"').astype(int)
    tri, a = [], 0
    for b in offs:
        poly = conn[a:b]; a = b
        for k in range(1, len(poly) - 1): tri += [int(poly[0]), int(poly[k]), int(poly[k + 1])]
    return {"positions": [round(float(x), 5) for x in pts], "indices": tri}

seqs = {}
seqs["cmc"] = sequence(f"{P}/OutputReference/ResultsCMC/subject01_walk1_states.sto", 60, "Computed Muscle Control (shipped with OpenSim)",
                       "Muscle-driven forward simulation of subject01 tracking measured walking, 0.53-1.99 s; OpenSim's reference output.")
seqs["forward"] = sequence(f"{P}/OutputReference/ResultsForward/subject01_walk1_states.sto", 120, "Forward dynamics (shipped with OpenSim)",
                           "Forward Dynamics tool integrating the 92-muscle model open loop from the CMC muscle controls, 0.80-1.18 s; OpenSim's reference output.")
try:
    path, ok = forward(); t, _, _ = read_states(path)
    seqs["rerun"] = sequence(path, 120, f"Forward dynamics re-run here in OpenSim {osim.GetVersion()} (diverges)",
                             f"The same Forward Dynamics setup run on this machine just now, {t[0]:.2f}-{t[-1]:.2f} s. In this OpenSim version the open-loop integration drifts from the shipped result: the right knee hyperextends far outside its range. Kept because it is real output and it takes the model outside the range the benchmark tested.")
    print("forward ok", ok, t[0], t[-1], len(t))
except Exception as e: print("forward failed:", repr(e)[:300])
files = sorted(set(re.findall(r"<mesh_file>\s*([^<\s]+)\s*</mesh_file>", open(MODEL).read())))
geom = {f: vtp(f"{models}/Geometry/{f}") for f in files if os.path.exists(f"{models}/Geometry/{f}")}
json.dump({"opensim": osim.GetVersionAndDate(), "model": "subject01_simbody_adjusted.osim", "sequences": seqs}, open(f"{out}/walk.json", "w"))
json.dump(geom, open(f"{out}/geometry.json", "w"))
print("meshes", len(geom), "of", len(files), "vertices", sum(len(g["positions"]) // 3 for g in geom.values()))
for k, s in seqs.items(): print(k, len(s["times"]), "frames", s["times"][0], s["times"][-1])
