"""Python peer: runs OpenSim 4.6 for analyses that should not be re-implemented.
   python peer.py ik <in.json> <out.json>"""
import sys, json, math, os, tempfile


def ik(inp):
    import opensim as osim
    osim.Logger.setLevelString("Error")
    model = osim.Model(inp["model"])
    model.initSystem()
    t0, t1 = float(inp["timeRange"][0]), float(inp["timeRange"][1])
    with tempfile.TemporaryDirectory() as tmp:
        tool = osim.InverseKinematicsTool(inp["setup"])
        tool.setModel(model)
        tool.setMarkerDataFileName(inp["markers"])
        tool.setStartTime(t0)
        tool.setEndTime(t1)
        tool.setResultsDir(tmp)
        out = os.path.join(tmp, "ik.mot")
        tool.setOutputMotionFileName(out)
        tool.set_report_errors(False)
        tool.set_report_marker_locations(False)
        tool.run()
        table = osim.TimeSeriesTable(out)
        md = table.getTableMetaDataKeys()
        in_deg = True
        if "inDegrees" in list(md):
            in_deg = str(table.getTableMetaDataString("inDegrees")).strip().lower() == "yes"
        times = [float(t) for t in table.getIndependentColumn()]
        coords = {}
        cset = model.getCoordinateSet()
        rot = {}
        for i in range(cset.getSize()):
            c = cset.get(i)
            rot[c.getName()] = (c.getMotionType() == osim.Coordinate.Rotational)
        for name in table.getColumnLabels():
            col = table.getDependentColumn(name)
            vals = [float(col[k]) for k in range(col.size())]
            if in_deg and rot.get(name, False):
                vals = [math.radians(v) for v in vals]
            coords[name] = vals
    return {"times": times, "coordinates": coords}


if __name__ == "__main__":
    verb, a, b = sys.argv[1:4]
    if verb != "ik":
        sys.exit("usage: peer.py ik <in.json> <out.json>")
    res = ik(json.load(open(a)))
    json.dump(res, open(b, "w"))
    print(f"ik: {len(res['times'])} frames, {len(res['coordinates'])} coordinates")
