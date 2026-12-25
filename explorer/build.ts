// Build and serve the architecture explorer.
//
//   deno run -A explorer/build.ts            -> explorer/dist/model.json + explorer/dist/explorer.js
//   deno run -A explorer/build.ts --serve    -> also serve it at http://localhost:8141/
//
// The server hands out source files for the code pane under /src/, but only files that are in
// the model (or named by it), so it is not a general file server.
import { extract } from "./extract.ts";
import { classFiles, extractClasses } from "./classes.ts";

const here = new URL(".", import.meta.url).pathname;
const root = here.replace(/explorer\/$/, "");
const dist = here + "dist/";
await Deno.mkdir(dist, { recursive: true });

const model = await extract();
await Deno.writeTextFile(dist + "model.json", JSON.stringify(model));
console.log(`model: ${model.modules.length} modules, ${model.edges.length} imports, ${model.apps.length} apps`);
const cm = extractClasses(classFiles(model));
await Deno.writeTextFile(dist + "classes.json", JSON.stringify(cm));
console.log(`classes: ${cm.types.length} types, ${cm.makers.length} makers, ${cm.refs.length} member uses`);

const { code } = await new Deno.Command(Deno.execPath(), {
  args: ["run", "-A", "npm:esbuild@0.21.5", here + "explorer-browser.ts", "--bundle", "--format=esm", "--target=es2022", "--sourcemap", `--outfile=${dist}explorer.js`],
  stdout: "inherit", stderr: "inherit",
}).output();
if (code !== 0) Deno.exit(code);

if (Deno.args.includes("--serve")) {
  const { serveDir } = await import("jsr:@std/http@1/file-server");
  const allowed = new Set<string>([...model.modules.map((m) => m.id), "api/sl.d.ts", "mrson/schema/mrson-core.schema.json"]);
  const port = 8141;
  Deno.serve({ port }, async (req) => {
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path.startsWith("/src/")) {
      const id = path.slice(5);
      if (!allowed.has(id)) return new Response("not in the model", { status: 404 });
      const file = id.includes(":") ? `${root}../${id.replace(":", "/")}` : root + id;
      try { return new Response(await Deno.readTextFile(file), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }); }
      catch { return new Response("missing", { status: 404 }); }
    }
    return serveDir(req, { fsRoot: here, quiet: true });
  });
  console.log(`explorer: http://localhost:${port}/`);
}
