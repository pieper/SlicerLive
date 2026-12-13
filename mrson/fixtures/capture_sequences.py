"""Capture what 3D Slicer's Sequences module actually does, as ground truth for logic/sequences.ts.

Run inside Slicer (it builds its own small scene; no data is loaded):

    Slicer --ignore-slicerrc --python-script <abs path>/mrson/fixtures/capture_sequences.py <outdir>

Writes into <outdir>:
    slicer-sequences.mrson.json   the scene as serialize_mrson.py emits it  -> mrson/fixtures/
    sequences.truth.json          Slicer's answers                          -> logic/

The scene: a transform sequence T (master) with items at 0, 0.5, 1, 1.5, 2 s (translation x = 10*t)
and a fiducial sequence F with items only at 0 s (1 point) and 1 s (2 points), so three of the five
time points are missing from F. One browser plays both; Slicer creates the two proxy nodes.

The truth file records, for the same inputs the TypeScript test replays:
    lookup      GetItemNumberFromIndexValue for a list of values, exact and not
    insert      SetDataNodeAtValue for a list of values: the index order afterwards
    selectNext  SelectNextItem for (selected, increment, looped): new selection + playbackActive
    browse      for every missing-item mode x saveChanges: after selecting each item in ORDER, the two
                proxies' content and F's index values (saveChanges can add items to F)
    names       proxy names with OverwriteProxyName on, in both index display modes
    writeBack   an edit of the F proxy with saveChanges on: what F stores afterwards
"""
import json
import os
import sys

import slicer
import vtk

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "LiveStory"))
import LiveStoryLib.serialize_mrson as SM  # noqa: E402

T_INDEX = ["0", "0.5", "1", "1.5", "2"]
F_ITEMS = {"0": [[1.0, 2.0, 3.0]], "1": [[4.0, 5.0, 6.0], [7.0, 8.0, 9.0]]}
ORDER = [0, 1, 2, 3, 4, 1]
MODES = ["createFromPrevious", "createFromDefault", "setToDefault", "ignore", "displayHidden"]
MODE_ENUM = {"createFromPrevious": "MissingItemCreateFromPrevious", "createFromDefault": "MissingItemCreateFromDefault",
             "setToDefault": "MissingItemSetToDefault", "ignore": "MissingItemIgnore",
             "displayHidden": "MissingItemDisplayHidden"}
LOOKUPS = ["0", "0.5", "0.5004", "0.5011", "0.4989", "0.75", "1", "1.0", "1.999", "2", "2.0005",
           "2.002", "3", "-0.0005", "-0.002", "-1", "abc", ""]
INSERTS = ["-1", "0", "0.25", "0.5", "0.5004", "0.75", "1.75", "2", "2.5"]


def build():
    """A fresh scene: sequences T and F under one browser, Slicer-made proxies, item 0 selected."""
    slicer.mrmlScene.Clear(0)
    logic = slicer.modules.sequences.logic()
    seq_t = slicer.mrmlScene.AddNewNodeByClass("vtkMRMLSequenceNode", "T")
    seq_f = slicer.mrmlScene.AddNewNodeByClass("vtkMRMLSequenceNode", "F")
    for s in (seq_t, seq_f):
        s.SetIndexName("time"); s.SetIndexUnit("s"); s.SetIndexType(s.NumericIndex)
    for iv in T_INDEX:
        t = slicer.vtkMRMLLinearTransformNode()
        m = vtk.vtkMatrix4x4(); m.SetElement(0, 3, 10.0 * float(iv))
        t.SetMatrixTransformToParent(m)
        seq_t.SetDataNodeAtValue(t, iv)
    for iv, pts in F_ITEMS.items():
        f = slicer.vtkMRMLMarkupsFiducialNode()
        for p in pts:
            f.AddControlPoint(p[0], p[1], p[2])
        seq_f.SetDataNodeAtValue(f, iv)
    browser = slicer.mrmlScene.AddNewNodeByClass("vtkMRMLSequenceBrowserNode", "Browser")
    browser.SetAndObserveMasterSequenceNodeID(seq_t.GetID())
    logic.AddSynchronizedNode(seq_f, None, browser)
    browser.SetSelectedItemNumber(0)
    logic.UpdateProxyNodesFromSequences(browser)
    return logic, seq_t, seq_f, browser


def state(seq_f, browser, seq_t):
    """The observable result of an update: both proxies' content and F's index values."""
    pt = browser.GetProxyNode(seq_t)
    pf = browser.GetProxyNode(seq_f)
    out = {"selected": browser.GetSelectedItemNumber(),
           "fIndex": [seq_f.GetNthIndexValue(i) for i in range(seq_f.GetNumberOfDataNodes())]}
    if pt is not None:
        out["toParent"] = SM._transform_node(pt, pt.GetID())["toParent"]
    if pf is not None:
        out["points"] = [c["position"] for c in SM._markup_node(pf, pf.GetID())["controlPoints"]]
    return out


def main(outdir):
    os.makedirs(outdir, exist_ok=True)
    truth = {"slicer": slicer.app.applicationVersion, "revision": slicer.app.revision,
             "tIndex": T_INDEX, "fItems": F_ITEMS, "order": ORDER}

    # the fixture: the scene as built, serialized by the shipped producer
    logic, seq_t, seq_f, browser = build()
    res = SM.serialize_mrson(outdir, "slicer-sequences")
    doc = json.load(open(res["scene"]))
    proxies = [browser.GetProxyNode(seq_t).GetID(), browser.GetProxyNode(seq_f).GetID()]
    keep = [seq_t.GetID(), seq_f.GetID(), browser.GetID()] + proxies
    for pid in proxies:
        keep += doc["nodes"][pid].get("refs", {}).get("display", [])
    doc["nodes"] = {k: v for k, v in doc["nodes"].items() if k in keep}
    json.dump(doc, open(res["scene"], "w"), indent=1)
    truth["ids"] = {"T": seq_t.GetID(), "F": seq_f.GetID(), "browser": browser.GetID(),
                    "proxyT": browser.GetProxyNode(seq_t).GetID(), "proxyF": browser.GetProxyNode(seq_f).GetID()}

    truth["lookup"] = [{"value": v, "exact": seq_t.GetItemNumberFromIndexValue(v, True),
                        "before": seq_t.GetItemNumberFromIndexValue(v, False)} for v in LOOKUPS]
    # GetInsertPosition is not wrapped for Python: do the insert on a copy and read the order back.
    ins = []
    for v in INSERTS:
        c = slicer.vtkMRMLSequenceNode()
        c.SetIndexType(c.NumericIndex)
        for iv in T_INDEX:
            c.SetDataNodeAtValue(slicer.vtkMRMLLinearTransformNode(), iv)
        c.SetDataNodeAtValue(slicer.vtkMRMLLinearTransformNode(), v)
        ins.append({"value": v, "index": [c.GetNthIndexValue(i) for i in range(c.GetNumberOfDataNodes())]})
    truth["insert"] = ins

    sel = []
    for looped in (True, False):
        for start in (-1, 0, 2, 4):
            for inc in (1, 2, 3, 7, -1, -3, -6):
                browser.SetPlaybackLooped(looped)
                browser.SetSelectedItemNumber(start)
                browser.SetPlaybackActive(True)
                ret = browser.SelectNextItem(inc)
                sel.append({"looped": looped, "start": start, "increment": inc, "returned": ret,
                            "selected": browser.GetSelectedItemNumber(), "playbackActive": bool(browser.GetPlaybackActive())})
                browser.SetPlaybackActive(False)
    truth["selectNext"] = sel

    browse = []
    for save in (False, True):
        for mode in MODES:
            logic, seq_t, seq_f, browser = build()
            browser.SetSaveChanges(seq_f, save)
            browser.SetMissingItemMode(seq_f, getattr(browser, MODE_ENUM[mode]))
            logic.UpdateProxyNodesFromSequences(browser)
            steps = [state(seq_f, browser, seq_t)]
            for i in ORDER:
                browser.SetSelectedItemNumber(i)
                logic.UpdateProxyNodesFromSequences(browser)
                steps.append(state(seq_f, browser, seq_t))
            browse.append({"saveChanges": save, "missingItemMode": mode, "steps": steps})
    truth["browse"] = browse

    logic, seq_t, seq_f, browser = build()
    names = []
    for mode in (browser.IndexDisplayAsIndexValue, browser.IndexDisplayAsIndex):
        browser.SetIndexDisplayMode(mode)
        browser.SetOverwriteProxyName(seq_t, True)
        browser.SetOverwriteProxyName(seq_f, True)
        for i in (0, 1, 4):
            browser.SetSelectedItemNumber(i)
            logic.UpdateProxyNodesFromSequences(browser)
            names.append({"mode": "indexValue" if mode == browser.IndexDisplayAsIndexValue else "itemNumber",
                          "selected": i, "T": browser.GetProxyNode(seq_t).GetName(),
                          "F": browser.GetProxyNode(seq_f).GetName()})
    truth["names"] = names

    # proxy edit with saveChanges on, at an item F has (index 2 -> "1") and one it lacks (index 3 -> "1.5")
    wb = []
    for mode in ("createFromPrevious", "setToDefault"):
        for selected in (2, 3):
            logic, seq_t, seq_f, browser = build()
            browser.SetSaveChanges(seq_f, True)
            browser.SetMissingItemMode(seq_f, getattr(browser, MODE_ENUM[mode]))
            browser.SetSelectedItemNumber(selected)
            logic.UpdateProxyNodesFromSequences(browser)
            pf = browser.GetProxyNode(seq_f)
            pf.AddControlPoint(100.0, 200.0, 300.0)
            slicer.app.processEvents()
            stored = []
            for i in range(seq_f.GetNumberOfDataNodes()):
                d = seq_f.GetNthDataNode(i)
                stored.append({"index": seq_f.GetNthIndexValue(i),
                               "points": [c["position"] for c in SM._markup_node(d, "x")["controlPoints"]]})
            wb.append({"missingItemMode": mode, "selected": selected, "edit": [100.0, 200.0, 300.0],
                       "stored": stored,
                       "proxyPoints": [c["position"] for c in SM._markup_node(pf, pf.GetID())["controlPoints"]]})
    truth["writeBack"] = wb

    json.dump(truth, open(os.path.join(outdir, "sequences.truth.json"), "w"), indent=1)
    print("capture_sequences: wrote", outdir, flush=True)


if __name__ == "__main__" or True:
    code = 0
    try:
        slicer.util.mainWindow().hide()
        main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "captured"))
    except Exception:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        sys.stdout.flush(); sys.stderr.flush()
        code = 1
    slicer.util.exit(code)
