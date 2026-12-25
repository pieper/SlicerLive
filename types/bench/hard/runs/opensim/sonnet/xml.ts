// Minimal XML reader: elements, attributes, text; comments, PIs and CDATA handled.
export interface XNode { tag: string; attrs: Record<string, string>; children: XNode[]; text: string }

export function parseXml(src: string): XNode {
  let i = 0;
  const n = src.length;
  const root: XNode = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack: XNode[] = [root];
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) stack[stack.length - 1].text += src.slice(i, lt);
    if (src.startsWith("<!--", lt)) { i = src.indexOf("-->", lt + 4) + 3; continue; }
    if (src.startsWith("<![CDATA[", lt)) { const e = src.indexOf("]]>", lt); stack[stack.length - 1].text += src.slice(lt + 9, e); i = e + 3; continue; }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) { i = src.indexOf(">", lt) + 1; continue; }
    const gt = src.indexOf(">", lt);
    if (src[lt + 1] === "/") { stack.pop(); i = gt + 1; continue; }
    let body = src.slice(lt + 1, gt);
    const selfClose = body.endsWith("/");
    if (selfClose) body = body.slice(0, -1);
    const m = /^([^\s/>]+)/.exec(body)!;
    const node: XNode = { tag: m[1], attrs: {}, children: [], text: "" };
    const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    const rest = body.slice(m[0].length);
    while ((a = re.exec(rest))) node.attrs[a[1]] = a[3] ?? a[4];
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
    i = gt + 1;
  }
  return root.children[0];
}

export const child = (n: XNode | undefined, tag: string): XNode | undefined => n?.children.find((c) => c.tag === tag);
export const kids = (n: XNode | undefined, tag?: string): XNode[] => n ? (tag ? n.children.filter((c) => c.tag === tag) : n.children) : [];
export const txt = (n: XNode | undefined, tag: string, d = ""): string => (child(n, tag)?.text ?? d).trim();
export const nums = (s: string): number[] => s.trim().split(/\s+/).filter((x) => x.length).map(Number);
