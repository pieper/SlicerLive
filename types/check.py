"""Read the type descriptions exported by types/registry.ts and check nodes against them.

    python3 types/check.py types/dist/types.json nodes.json   -> one line per node: id, then issues

Standard library only. This is the whole of what another language needs in order to use the
types: the export is plain JSON, and a shape is one of a dozen kinds.
"""
import json
import sys


class Types:
    def __init__(self, doc):
        self.doc = doc
        self.types = doc["types"]
        self.records = doc["records"]
        self.aliases = doc["aliases"]
        self.by_wire = {t["type"]: n for n, t in self.types.items() if "subtype" not in t}

    def type_of(self, node):
        sub = node.get("subtype")
        if isinstance(sub, str) and sub in self.types and self.types[sub]["type"] == node.get("type"):
            return sub
        return self.by_wire.get(node.get("type"))

    def is_a(self, name, ancestor):
        while name in self.types:
            if name == ancestor:
                return True
            name = self.types[name]["extends"]
        return False

    def all_fields(self, name):
        chain = []
        while name in self.types:
            chain.append(self.types[name])
            name = self.types[name]["extends"]
        out = {}
        for t in reversed(chain):
            out.update(t["fields"])
        return out

    def record_fields(self, name, seen=None):
        seen = seen or set()
        r, out = self.records[name], {}
        for e in r["extends"]:
            if e in self.records and e not in seen:
                seen.add(e)
                out.update(self.record_fields(e, seen))
        out.update(r["fields"])
        return out

    def check(self, node):
        name = self.type_of(node)
        if name is None:
            return []
        issues = []
        fields = self.all_fields(name)
        self._fields(fields, node, "#", issues)
        refs = node.get("refs")
        if isinstance(refs, dict):
            for k, f in fields.items():
                if f["shape"]["k"] == "ref" and k in refs:
                    v = refs[k]
                    ok = isinstance(v, list) and all(isinstance(x, str) for x in v) and (f["shape"].get("many") or len(v) <= 1)
                    if not ok:
                        issues.append("#/refs/" + k)
        return issues

    def _fields(self, fields, v, path, issues):
        if not isinstance(v, dict):
            issues.append(path)
            return
        for k, f in fields.items():
            if f["shape"]["k"] == "ref":
                continue
            p = path + "/" + k
            if k not in v:
                if not f.get("optional") and "default" not in f:
                    issues.append(p)
            elif v[k] is None:
                if not f.get("nullable"):
                    issues.append(p)
            else:
                self._shape(f["shape"], v[k], p, issues)

    def _shape(self, s, v, path, issues):
        k = s["k"]
        num = isinstance(v, (int, float)) and not isinstance(v, bool)
        if k == "any":
            return
        if k == "boolean":
            ok = isinstance(v, bool)
        elif k == "string":
            ok = isinstance(v, str)
        elif k == "number":
            ok = num and (not s.get("int") or float(v).is_integer())
        elif k == "enum":
            ok = any(v == x and isinstance(v, bool) == isinstance(x, bool) for x in s["values"])
        elif k == "array":
            ok = isinstance(v, list)
            if ok and "len" in s and len(v) != s["len"]:
                issues.append(path)
            if ok:
                for i, x in enumerate(v):
                    self._shape(s["of"], x, "%s/%d" % (path, i), issues)
        elif k == "tuple":
            ok = isinstance(v, list) and len(v) == len(s["items"])
            if ok:
                for i, x in enumerate(v):
                    self._shape(s["items"][i], x, "%s/%d" % (path, i), issues)
        elif k == "object":
            return self._fields(s["fields"], v, path, issues)
        elif k == "map":
            ok = isinstance(v, dict)
            if ok:
                for key, x in v.items():
                    self._shape(s["of"], x, path + "/" + key, issues)
        elif k == "union":
            ok = False
            for o in s["of"]:
                sub = []
                self._shape(o, v, path, sub)
                if not sub:
                    ok = True
                    break
        elif k == "named":
            n = s["name"]
            if n in self.records:
                return self._fields(self.record_fields(n), v, path, issues)
            if n in self.aliases:
                return self._shape(self.aliases[n], v, path, issues)
            return
        else:
            ok = True
        if not ok:
            issues.append(path)


if __name__ == "__main__":
    types = Types(json.load(open(sys.argv[1])))
    for node in json.load(open(sys.argv[2])):
        print(json.dumps({"id": node.get("id"), "type": types.type_of(node), "issues": sorted(set(types.check(node)))}))
