// A tiny HTTP server over a directory: GET with Range, HEAD, and opt-in PUT, with CORS.
//
// It is what makes the MRCOM flow testable in a browser at all. File System Access needs a user
// gesture that CDP cannot synthesise, so harness/mrcom.browser.test.ts serves a throwaway
// ctkDICOMDatabase through this and opens the page with ?db=<url>&dbwrite=1 - the same code path a
// Firefox or Safari user would take, since neither has a directory picker.
//
// Deliberately tiny and local-only: it refuses any path that escapes its root, and it is started
// and stopped by the test that needs it.

export interface DirectoryServer {
  url: string;
  port: number;
  /** Files PUT to it, in order, for a test to assert on. */
  written: string[];
  close(): Promise<void>;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, PUT, OPTIONS",
  "access-control-allow-headers": "range, content-type",
  "access-control-expose-headers": "content-length, content-range, accept-ranges",
};

/** Resolve a request path inside the root, or null when it tries to escape. */
function resolve(root: string, pathname: string): string | null {
  const parts = decodeURIComponent(pathname).split("/").filter((p) => p && p !== ".");
  if (parts.some((p) => p === "..")) return null;
  return parts.length ? `${root}/${parts.join("/")}` : null;
}

/**
 * Serve a directory over HTTP.
 *
 * @param root the directory to serve
 * @param options.write true to accept PUT (creating parent directories)
 * @returns the server, with its URL
 */
export function serveDirectory(
  root: string,
  options: { write?: boolean; port?: number } = {},
): DirectoryServer {
  const written: string[] = [];
  const server = Deno.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    onListen: () => {/* quiet */},
  }, async (request) => {
    const { pathname } = new URL(request.url);
    const path = resolve(root, pathname);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (!path) return new Response("bad path", { status: 400, headers: CORS });

    if (request.method === "PUT") {
      if (!options.write) return new Response("read-only", { status: 405, headers: CORS });
      const parent = path.slice(0, path.lastIndexOf("/"));
      await Deno.mkdir(parent, { recursive: true });
      await Deno.writeFile(path, new Uint8Array(await request.arrayBuffer()));
      written.push(pathname.replace(/^\//, ""));
      return new Response(null, { status: 201, headers: CORS });
    }

    let info: Deno.FileInfo;
    try {
      info = await Deno.stat(path);
    } catch {
      return new Response("not found", { status: 404, headers: CORS });
    }
    if (info.isDirectory) {
      return new Response(null, { status: 200, headers: { ...CORS, "content-length": "0" } });
    }
    const headers = { ...CORS, "accept-ranges": "bytes", "content-length": String(info.size) };
    if (request.method === "HEAD") return new Response(null, { status: 200, headers });

    const range = request.headers.get("range");
    const match = range && /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const from = Number(match[1]);
      const to = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      if (from > to) {
        return new Response(null, { status: 416, headers: { ...CORS, "content-range": `bytes */${info.size}` } });
      }
      const file = await Deno.open(path, { read: true });
      try {
        await file.seek(from, Deno.SeekMode.Start);
        const buffer = new Uint8Array(to - from + 1);
        let filled = 0;
        while (filled < buffer.length) {
          const got = await file.read(buffer.subarray(filled));
          if (got === null || got === 0) break;
          filled += got;
        }
        return new Response(buffer.subarray(0, filled) as unknown as BodyInit, {
          status: 206,
          headers: {
            ...CORS,
            "accept-ranges": "bytes",
            "content-length": String(filled),
            "content-range": `bytes ${from}-${from + filled - 1}/${info.size}`,
          },
        });
      } finally {
        file.close();
      }
    }
    return new Response(await Deno.readFile(path) as unknown as BodyInit, { status: 200, headers });
  });

  return {
    url: `http://127.0.0.1:${server.addr.port}/`,
    port: server.addr.port,
    written,
    close: () => server.shutdown(),
  };
}

if (import.meta.main) {
  const root = Deno.args.find((a) => !a.startsWith("--"));
  if (!root) {
    console.error("usage: deno run -A harness/dicomdb-server.ts <dir> [--write] [--port=N]");
    Deno.exit(2);
  }
  const port = Number(Deno.args.find((a) => a.startsWith("--port="))?.slice(7) ?? 0) || 8131;
  const server = serveDirectory(root, { write: Deno.args.includes("--write"), port });
  console.log(`serving ${root} at ${server.url}`);
  console.log(
    `open render/demos/mrcom.html?db=${encodeURIComponent(server.url)}` +
      (Deno.args.includes("--write") ? "&dbwrite=1" : ""),
  );
}
