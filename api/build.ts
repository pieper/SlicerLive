// Build the SlicerLive runtime bundle that page scripts import (no build step for them).
//
//   deno run -A api/build.ts            -> api/dist/slicerlive.js (+ the DICOM worker's files, sl.d.ts)
//   deno run -A api/build.ts --serve    -> also serve api/ at http://localhost:8140/
//
// The DICOM worker is loaded relative to the bundle, so it is copied next to it.
const here = new URL(".", import.meta.url).pathname;
const dist = here + "dist/";
await Deno.mkdir(dist, { recursive: true });

const build = new Deno.Command(Deno.execPath(), {
  args: ["run", "-A", "npm:esbuild@0.21.5", here + "mod.ts", "--bundle", "--format=esm", "--target=es2022",
    "--sourcemap", `--outfile=${dist}slicerlive.js`],
  stdout: "inherit", stderr: "inherit",
});
const { code } = await build.output();
if (code !== 0) Deno.exit(code);

for (const [from, to] of [
  ["../render/vendor/idc_tools/idc-worker.js", "idc-worker.js"],
  ["../render/vendor/idc_tools/dicom-volume.js", "dicom-volume.js"],
  ["../render/vendor/dcmjs/dcmjs.min.js", "dcmjs.min.js"],
  ["sl.d.ts", "sl.d.ts"],
]) await Deno.copyFile(here + from, dist + to);
console.log("built " + dist + "slicerlive.js");

if (Deno.args.includes("--serve")) {
  const { serveDir } = await import("jsr:@std/http@1/file-server");
  const port = 8140;
  Deno.serve({ port }, (req) => serveDir(req, { fsRoot: here, quiet: true }));
  console.log(`examples: http://localhost:${port}/examples/`);
}
