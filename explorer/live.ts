// Capture what is alive in a running app, for the class browser's "Running" source:
//
//   deno run -A explorer/live.ts <part of the tab's url> [--port 9222]   -> explorer/dist/live.json
//
// Works on any page in a Chrome started with --remote-debugging-port, with no change to the app:
// Chrome is asked for every object on the heap (Runtime.queryObjects on Object.prototype), and
// probe.ts groups them by class inside the page. Objects held only in closures are found too,
// which no in-page walk from globals could do.
import { CDP } from "../harness/cdp.ts";
import { type LiveModel, summarize } from "./probe.ts";

export async function capture(urlMatch: string, port = 9222): Promise<LiveModel> {
  const c = await CDP.attachToPage(port, urlMatch);
  await c.send("Runtime.enable");
  const page = await c.send<{ result: { value: { title: string; url: string } } }>("Runtime.evaluate", { expression: "({title: document.title, url: location.href})", returnByValue: true });
  const proto = await c.send<{ result: { objectId: string } }>("Runtime.evaluate", { expression: "Object.prototype" });
  const all = await c.send<{ objects: { objectId: string } }>("Runtime.queryObjects", { prototypeObjectId: proto.result.objectId });
  const out = await c.send<{ result: { value: LiveModel["classes"] }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.callFunctionOn", {
    objectId: all.objects.objectId, returnByValue: true,
    functionDeclaration: `function () { return (${summarize.toString()})(this); }`,
  });
  if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text);
  await c.send("Runtime.releaseObjectGroup", { objectGroup: "" }).catch(() => {});
  return { ...page.result.value, captured: new Date().toISOString(), classes: out.result.value };
}

if (import.meta.main) {
  const match = Deno.args.find((a) => !a.startsWith("--")) ?? "";
  const pi = Deno.args.indexOf("--port");
  const live = await capture(match, pi >= 0 ? +Deno.args[pi + 1] : 9222);
  await Deno.mkdir(new URL("./dist/", import.meta.url), { recursive: true });
  await Deno.writeTextFile(new URL("./dist/live.json", import.meta.url), JSON.stringify(live));
  console.log(`${live.title} (${live.url}): ${live.classes.length} classes, ${live.classes.reduce((s, x) => s + x.count, 0)} instances`);
  for (const k of live.classes) console.log(`  ${String(k.count).padStart(5)}  ${k.chain.map((l) => l.name).join(" < ")}${k.overridden.length ? `   replaced on an instance: ${k.overridden.join(", ")}` : ""}`);
  Deno.exit(0); // the debugger socket would keep the process alive
}
