// Build and serve the OpenSim demo page.
//   deno run -A types/bench/hard/demo/opensim/build.ts --serve   -> http://localhost:8143/bench/hard/demo/opensim/
// Needs types/dist (deno run -A types/build.ts) for the compiler, and data/ (prep.py).
const here = new URL(".", import.meta.url).pathname, types = new URL("../../../../", import.meta.url).pathname;
const { code } = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", "npm:esbuild@0.21.5", here + "page.ts", "--bundle", "--format=esm", "--target=es2022", "--sourcemap", "--log-level=warning", `--outfile=${here}dist/page.js`], stdout: "inherit", stderr: "inherit" }).output();
if (code !== 0) Deno.exit(code);
console.log("built", here + "dist/page.js");
if (Deno.args.includes("--serve")) {
  const { serveDir } = await import("jsr:@std/http@1/file-server");
  Deno.serve({ port: 8143 }, (req) => serveDir(req, { fsRoot: types, quiet: true, headers: ["cache-control: no-store"] }));
  console.log("demo: http://localhost:8143/bench/hard/demo/opensim/");
}
