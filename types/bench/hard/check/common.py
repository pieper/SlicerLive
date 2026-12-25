import json, os, subprocess, sys, time, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
# Python with opensim / warp / numpy installed for the checkers (set SL_BENCH_PY to a venv's python).
PY = os.environ.get("SL_BENCH_PY", sys.executable)
def rundir(task, model): return f"{REPO}/types/bench/hard/runs/{task}/{model}"
def call(cmd, timeout=900):
    t = time.time()
    try:
        p = subprocess.run(cmd, cwd=REPO, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout + p.stderr)[-6000:], time.time() - t
    except subprocess.TimeoutExpired:
        return -9, "timeout", time.time() - t
def run_ts(task, model, verb, inp, work, tag, timeout=900):
    """inp: dict -> returns (out dict or None, note, seconds)"""
    fi, fo = f"{work}/{tag}.in.json", f"{work}/{tag}.{model}.out.json"
    json.dump(inp, open(fi, "w"))
    if os.path.exists(fo): os.remove(fo)
    rt = f"{rundir(task, model)}/run.ts"
    if not os.path.exists(rt): return None, "no run.ts", 0
    rc, tail, s = call(["deno", "run", "-A", "--unstable-webgpu", rt, verb, fi, fo], timeout)
    return load(fo, rc, tail), tail if rc else "", s
def run_py(task, model, script, verb, inp, work, tag, timeout=900):
    fi, fo = f"{work}/{tag}.in.json", f"{work}/{tag}.{model}.py.out.json"
    json.dump(inp, open(fi, "w"))
    if os.path.exists(fo): os.remove(fo)
    sp = f"{rundir(task, model)}/{script}"
    if not os.path.exists(sp): return None, f"no {script}", 0
    rc, tail, s = call([PY, sp, verb, fi, fo], timeout)
    return load(fo, rc, tail), tail if rc else "", s
def load(fo, rc, tail):
    try: return json.load(open(fo))
    except Exception: return None
def scene(task, model):
    u = f"{rundir(task, model)}/unit.ts"
    if not os.path.exists(u): return {"pass": False, "error": "no unit.ts"}
    rc, tail, s = call(["deno", "run", "-A", f"{HERE}/scene-check.ts", u, task], 120)
    try: return json.loads(tail[tail.index("{"):].strip().splitlines()[-1])
    except Exception: return {"pass": False, "error": tail[-200:]}
