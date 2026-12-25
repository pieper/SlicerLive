import { assertEquals } from "jsr:@std/assert@1";
import type { MrsonNode } from "../render/mrson.ts";
import { childrenOf, effectiveVisible, folderChain, parentFolderId } from "./hierarchy.ts";

const nodes = new Map<string, MrsonNode>();
const put = (n: Record<string, unknown>) => nodes.set(n.id as string, n as unknown as MrsonNode);
put({ id: "top", type: "folder", name: "FOCUS", visible: true });
put({ id: "gpi", type: "folder", name: "GPi", refs: { folder: ["top"] } });            // visible by default
put({ id: "hidden", type: "folder", name: "Tracts", visible: false, refs: { folder: ["top"] } });
put({ id: "m1", type: "mesh", refs: { folder: ["gpi"] } });
put({ id: "m2", type: "mesh", refs: { folder: ["hidden"] } });
put({ id: "m3", type: "mesh", visible: false, refs: { folder: ["gpi"] } });
put({ id: "loose", type: "mesh" });
put({ id: "cyc1", type: "folder", refs: { folder: ["cyc2"] } });
put({ id: "cyc2", type: "folder", refs: { folder: ["cyc1"] } });

Deno.test("hierarchy: parent and chain follow refs.folder up to the root", () => {
  assertEquals(parentFolderId(nodes.get("m1")), "gpi");
  assertEquals(folderChain(nodes.get("m1"), nodes), ["gpi", "top"]);
  assertEquals(folderChain(nodes.get("loose"), nodes), []);
});

Deno.test("hierarchy: a hidden folder hides its branch; own visibility still counts; display visibility can be passed in", () => {
  assertEquals(effectiveVisible(nodes.get("m1"), nodes), true);
  assertEquals(effectiveVisible(nodes.get("m2"), nodes), false, "under a hidden folder");
  assertEquals(effectiveVisible(nodes.get("m3"), nodes), false, "own visible:false");
  assertEquals(effectiveVisible(nodes.get("m1"), nodes, false), false, "display node hidden");
  assertEquals(effectiveVisible(undefined, nodes), false);
});

Deno.test("hierarchy: a folder cycle terminates", () => {
  assertEquals(folderChain(nodes.get("cyc1"), nodes), ["cyc2", "cyc1"]);
  assertEquals(effectiveVisible(nodes.get("cyc1"), nodes), true);
});

Deno.test("hierarchy: childrenOf lists direct members, root = no folder", () => {
  assertEquals(childrenOf("gpi", nodes.values()).map((n) => n.id), ["m1", "m3"]);
  assertEquals(childrenOf(undefined, nodes.values()).map((n) => n.id), ["top", "loose"]);
});
