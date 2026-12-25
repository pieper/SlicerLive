// Build and serve the page that defines node types while it runs.
//
//   deno run -A types/build.ts            -> types/dist/{typescript.js, libs.json, page.js, types.json}
//   deno run -A types/build.ts --serve    -> also serve it at http://localhost:8142/
//
// The compiler is copied (minified) as a script the page loads on demand; nothing in the page
// is compiled ahead of time except the page's own code.
import { compilerPath, coreRegistry, read, readLibs } from "./deno.ts";

const here = new URL(".", import.meta.url).pathname, dist = here + "dist/";
await Deno.mkdir(dist, { recursive: true });
const esbuild = async (...args: string[]) => {
  const { code } = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", "npm:esbuild@0.21.5", ...args], stdout: "inherit", stderr: "inherit" }).output();
  if (code !== 0) Deno.exit(code);
};
const gz = async (path: string) => (await new Response(new Blob([await Deno.readFile(path)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()).byteLength;
const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`;

await esbuild(compilerPath(), "--minify", "--log-level=warning", `--outfile=${dist}typescript.js`);
await Deno.writeTextFile(dist + "libs.json", JSON.stringify(readLibs()));
await esbuild(here + "page.ts", "--bundle", "--format=esm", "--target=es2022", "--sourcemap", "--log-level=warning", `--outfile=${dist}page.js`);

const reg = coreRegistry();
const r = reg.define(read("examples/lnq-lesion.ts"));
if (!r.ok) { console.error(r.diagnostics); Deno.exit(1); }
await Deno.writeTextFile(dist + "types.json", JSON.stringify(reg.export(), null, 1));

for (const f of ["typescript.js", "libs.json", "page.js", "types.json"]) console.log(`${f.padEnd(14)} ${kb((await Deno.stat(dist + f)).size).padStart(8)}  gzip ${kb(await gz(dist + f)).padStart(7)}`);

if (Deno.args.includes("--serve")) {
  const { serveDir } = await import("jsr:@std/http@1/file-server");
  Deno.serve({ port: 8142 }, (req) => serveDir(req, { fsRoot: here, quiet: true, headers: ["cache-control: no-store"] }));
  console.log("types: http://localhost:8142/");
}
