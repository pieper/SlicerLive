// T1: the five shipped instance sources. No network: every fetch is a stub.
import { assert, assertEquals } from "../../../mrson/assert.ts";
import type { DicomSourceRef } from "../format.ts";
import { clearInstanceSources, instanceSourceFor, type ResolveCtx } from "../resolvers.ts";
import { localStudySource, registerLocalStudy } from "./local-study.ts";
import { firstDicomPart, wadoRsSource } from "./wado-rs.ts";
import { parseListKeys, s3Source } from "./s3.ts";
import { mcpSource } from "./mcp.ts";
import { idcSource, locateSeries } from "./idc.ts";

const source = (instances: string[], extra: Record<string, unknown> = {}): DicomSourceRef => ({
  kind: "dicom-series",
  nodeId: "img1",
  studyInstanceUID: "1.2.3.4",
  seriesInstanceUID: "1.2.3",
  instances,
  ...extra,
});

const ctxWith = (fetchImpl: unknown, extra: Partial<ResolveCtx> = {}): ResolveCtx => ({
  fetch: fetchImpl as typeof fetch,
  ...extra,
});

const bytesOf = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const textOf = (buffer: ArrayBuffer | null) => buffer ? new TextDecoder().decode(buffer) : null;

// --- local-study -------------------------------------------------------------------------------

Deno.test("local-study: the lookup is injected, so any store works with no code of its own", async () => {
  const store = new Map([["a", bytesOf("A")], ["c", bytesOf("C")]]);
  const impl = localStudySource({ lookup: (uid) => store.get(uid) ?? null });
  assertEquals(impl.scheme, "local-study");
  const got = await impl.fetchInstances(source(["a", "b", "c"]), { scheme: "local-study" }, ctxWith(null));
  assertEquals(got.map(textOf), ["A", null, "C"], "a miss is null, in place, not a gap");
});

Deno.test("local-study: a store that throws on a miss is still just a miss", async () => {
  const impl = localStudySource({
    lookup: (uid) => {
      if (uid === "b") throw new Error("ENOENT");
      return bytesOf(uid);
    },
  });
  const got = await impl.fetchInstances(source(["a", "b"]), { scheme: "local-study" }, ctxWith(null));
  assertEquals(got.map(textOf), ["a", null]);
});

Deno.test("local-study: registers under its own scheme, or another", () => {
  clearInstanceSources();
  registerLocalStudy({ lookup: () => null });
  registerLocalStudy({ lookup: () => null, scheme: "package" });
  assert(instanceSourceFor("local-study"), "the default scheme");
  assert(instanceSourceFor("package"), "and a second store beside it");
  clearInstanceSources();
});

// --- wado-rs -----------------------------------------------------------------------------------

Deno.test("wado-rs: the DICOM part is unwrapped from multipart/related", () => {
  const boundary = "BOUNDARY";
  const payload = new Uint8Array([0x44, 0x49, 0x43, 0x4d, 0x00, 0x0d, 0x0a, 0xff]); // DICM + CRLF inside
  const head = new TextEncoder().encode(
    `--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`,
  );
  const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + payload.length + tail.length);
  body.set(head);
  body.set(payload, head.length);
  body.set(tail, head.length + payload.length);

  const part = firstDicomPart(body, boundary);
  assert(part, "a part was found");
  // byte-exact, including the CRLF that happens to be inside the payload
  assertEquals(Array.from(part!), Array.from(payload));
});

Deno.test("wado-rs: a server that ignores Accept and returns the bare object still works", async () => {
  const impl = wadoRsSource();
  const seen: string[] = [];
  const got = await impl.fetchInstances(
    source(["1.2.3.1"]),
    { scheme: "wado-rs", url: "https://server/dicom-web" },
    ctxWith((url: string) => {
      seen.push(url);
      return Promise.resolve(new Response(bytesOf("RAW") as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "application/dicom" },
      }));
    }),
  );
  assertEquals(got.map(textOf), ["RAW"]);
  assertEquals(seen, ["https://server/dicom-web/studies/1.2.3.4/series/1.2.3/instances/1.2.3.1"]);
});

Deno.test("wado-rs: a hint that already names the series is used as given", async () => {
  const seen: string[] = [];
  await wadoRsSource().fetchInstances(
    source(["1.2.3.1"]),
    { scheme: "wado-rs", url: "https://server/dicom-web/studies/9/series/1.2.3" },
    ctxWith((url: string) => {
      seen.push(url);
      return Promise.resolve(new Response(null, { status: 404 }));
    }),
  );
  assertEquals(seen, ["https://server/dicom-web/studies/9/series/1.2.3/instances/1.2.3.1"]);
});

Deno.test("wado-rs: credentials come from the reader's environment, never the bundle", async () => {
  let authorization = "";
  await wadoRsSource().fetchInstances(
    source(["1.2.3.1"]),
    { scheme: "wado-rs", url: "https://server" },
    ctxWith((_url: string, init: RequestInit) => {
      authorization = new Headers(init.headers).get("authorization") ?? "";
      return Promise.resolve(new Response(null, { status: 401 }));
    }, { credentials: () => Promise.resolve({ Authorization: "Bearer t" }) }),
  );
  assertEquals(authorization, "Bearer t");
});

Deno.test("wado-rs: a failure is a null, not a throw", async () => {
  const got = await wadoRsSource().fetchInstances(
    source(["a", "b"]),
    { scheme: "wado-rs", url: "https://server" },
    ctxWith(() => Promise.reject(new Error("offline"))),
  );
  assertEquals(got, [null, null]);
});

// --- s3 ----------------------------------------------------------------------------------------

Deno.test("s3: ListObjectsV2 keys and continuation", () => {
  const page = `<?xml version="1.0"?><ListBucketResult>
    <Contents><Key>p/a.dcm</Key></Contents><Contents><Key>p/b&amp;c.dcm</Key></Contents>
    <IsTruncated>true</IsTruncated><NextContinuationToken>T2</NextContinuationToken>
  </ListBucketResult>`;
  const parsed = parseListKeys(page);
  assertEquals(parsed.keys, ["p/a.dcm", "p/b&c.dcm"]);
  assertEquals(parsed.next, "T2");
  assertEquals(parseListKeys("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>").next, undefined);
});

Deno.test("s3: an object named for its instance is matched by name, not by position", async () => {
  // The bucket listed them out of order; matching by position would transpose the volume.
  const listing = `<ListBucketResult>
    <Contents><Key>pfx/1.2.3.2.dcm</Key></Contents>
    <Contents><Key>pfx/1.2.3.1.dcm</Key></Contents>
    <IsTruncated>false</IsTruncated></ListBucketResult>`;
  const got = await s3Source().fetchInstances(
    source(["1.2.3.1", "1.2.3.2"]),
    { scheme: "s3", bucket: "idc-open-data", prefix: "pfx/" },
    ctxWith((url: string) =>
      Promise.resolve(
        url.includes("list-type=2")
          ? new Response(listing, { status: 200 })
          : new Response(bytesOf(url.slice(url.lastIndexOf("/") + 1)) as unknown as BodyInit, { status: 200 }),
      )
    ),
  );
  assertEquals(got.map(textOf), ["1.2.3.1.dcm", "1.2.3.2.dcm"]);
});

Deno.test("s3: keys that do not name instances fall back to listing order", async () => {
  const listing = `<ListBucketResult>
    <Contents><Key>pfx/0001</Key></Contents><Contents><Key>pfx/0002</Key></Contents>
    <IsTruncated>false</IsTruncated></ListBucketResult>`;
  const got = await s3Source().fetchInstances(
    source(["1.2.3.1", "1.2.3.2"]),
    { scheme: "s3", bucket: "b", prefix: "pfx/" },
    ctxWith((url: string) =>
      Promise.resolve(
        url.includes("list-type=2")
          ? new Response(listing, { status: 200 })
          : new Response(bytesOf(url.slice(url.lastIndexOf("/") + 1)) as unknown as BodyInit, { status: 200 }),
      )
    ),
  );
  assertEquals(got.map(textOf), ["0001", "0002"]);
});

Deno.test("s3: a hint without a bucket declines rather than failing the bundle", () => {
  assertEquals(s3Source().canResolve(source(["a"]), { scheme: "s3" }, ctxWith(null)), false);
  assertEquals(
    s3Source().canResolve(source(["a"]), { scheme: "s3", bucket: "b", prefix: "p/" }, ctxWith(null)),
    true,
  );
});

// --- idc ---------------------------------------------------------------------------------------

const idcFetch = (rows: unknown[], seen: string[] = []) => (url: string, init?: RequestInit) => {
  seen.push(url + (init?.body ? " " + String(init.body) : ""));
  if (url.endsWith("/sql")) return Promise.resolve(new Response(JSON.stringify({ rows }), { status: 200 }));
  if (url.includes("list-type=2")) {
    return Promise.resolve(
      new Response(
        `<ListBucketResult><Contents><Key>uuid-9/1.2.3.2.dcm</Key></Contents>
         <Contents><Key>uuid-9/1.2.3.1.dcm</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>`,
        { status: 200 },
      ),
    );
  }
  return Promise.resolve(new Response(bytesOf(url.slice(url.lastIndexOf("/") + 1)) as unknown as BodyInit, { status: 200 }));
};

Deno.test("idc: the series UID is asked of the API, and the bytes come from the bucket it names", async () => {
  const seen: string[] = [];
  const got = await idcSource({ apiBase: "https://idc.test/v3" }).fetchInstances(
    source(["1.2.3.1", "1.2.3.2"]),
    { scheme: "idc", seriesInstanceUID: "1.2.3" },
    ctxWith(idcFetch([{ aws_bucket: "idc-moved-data", crdc_series_uuid: "uuid-9" }], seen)),
  );
  assertEquals(got.map(textOf), ["1.2.3.1.dcm", "1.2.3.2.dcm"]);
  // the UID travels as a bound parameter, never as statement text
  assert(seen[0].startsWith("https://idc.test/v3/sql "), seen[0]);
  assertEquals(JSON.parse(seen[0].slice(seen[0].indexOf(" ") + 1)).params, ["1.2.3"]);
  assert(!JSON.parse(seen[0].slice(seen[0].indexOf(" ") + 1)).sql.includes("1.2.3"));
  // and the bucket is the one the API answered with, not one the bundle remembered
  assert(seen[1].startsWith("https://idc-moved-data.s3.us-east-1.amazonaws.com/?list-type=2&prefix=uuid-9%2F"), seen[1]);
});

Deno.test("idc: the hint may omit the series; the source's own UID is used", async () => {
  const where = await locateSeries("1.2.3", ctxWith(idcFetch([{ aws_bucket: "b", crdc_series_uuid: "u" }])), "https://idc.test/v3");
  assertEquals(where, { scheme: "s3", bucket: "b", prefix: "u/" });
  assertEquals(idcSource().canResolve(source(["a"]), { scheme: "idc" }, ctxWith(null)), true);
  assertEquals(idcSource().canResolve(source(["a"], { seriesInstanceUID: undefined }), { scheme: "idc" }, ctxWith(null)), false);
  assertEquals(idcSource().canResolve(source(["a"]), { scheme: "idc", seriesInstanceUID: "1.2'; DROP" }, ctxWith(null)), false);
});

Deno.test("idc: a series IDC does not have, or an API that is down, is a miss and not a throw", async () => {
  const unknown = await idcSource({ apiBase: "https://idc.test/v3" }).fetchInstances(
    source(["1.2.3.1", "1.2.3.2"]), { scheme: "idc" }, ctxWith(idcFetch([])),
  );
  assertEquals(unknown, [null, null]);
  const down = await idcSource().fetchInstances(
    source(["1.2.3.1"]), { scheme: "idc" }, ctxWith(() => Promise.reject(new Error("no egress"))),
  );
  assertEquals(down, [null]);
  const refused = await idcSource().fetchInstances(
    source(["1.2.3.1"]), { scheme: "idc" }, ctxWith(() => Promise.resolve(new Response("nope", { status: 503 }))),
  );
  assertEquals(refused, [null]);
});

// --- mcp ---------------------------------------------------------------------------------------

Deno.test("mcp: declines when the host gave no bridge", () => {
  assertEquals(mcpSource().canResolve(source(["a"]), { scheme: "mcp" }, ctxWith(null)), false);
  assertEquals(
    mcpSource().canResolve(source(["a"]), { scheme: "mcp" }, ctxWith(null, { mcpCall: () => Promise.resolve({}) })),
    true,
  );
});

Deno.test("mcp: a tool that answers with bytes", async () => {
  const got = await mcpSource().fetchInstances(
    source(["a", "b"]),
    { scheme: "mcp" },
    ctxWith(null, {
      mcpCall: (tool, args) => {
        assertEquals(tool, "resolve_dicom_series");
        assertEquals((args as { sopInstanceUIDs: string[] }).sopInstanceUIDs, ["a", "b"]);
        return Promise.resolve({ instances: [btoa("A"), null] });
      },
    }),
  );
  assertEquals(got.map(textOf), ["A", null]);
});

Deno.test("mcp: a tool that answers with a location hands off to that scheme", async () => {
  // The point of the bridge: MRCOM learns nothing about any archive's API shape.
  clearInstanceSources();
  const { registerInstanceSource } = await import("../resolvers.ts");
  registerInstanceSource({
    scheme: "s3",
    canResolve: () => true,
    fetchInstances: (s) => Promise.resolve(s.instances.map((uid) => bytesOf(`s3:${uid}`))),
  });
  const got = await mcpSource().fetchInstances(
    source(["a"]),
    { scheme: "mcp" },
    ctxWith(null, {
      mcpCall: () => Promise.resolve({ hint: { scheme: "s3", bucket: "b", prefix: "p/" } }),
    }),
  );
  assertEquals(got.map(textOf), ["s3:a"]);
  clearInstanceSources();
});

Deno.test("mcp: a tool that throws or answers nonsense is a miss, not a crash", async () => {
  const throws = await mcpSource().fetchInstances(
    source(["a"]),
    { scheme: "mcp" },
    ctxWith(null, { mcpCall: () => Promise.reject(new Error("no such tool")) }),
  );
  assertEquals(throws, [null]);
  const nonsense = await mcpSource().fetchInstances(
    source(["a"]),
    { scheme: "mcp" },
    ctxWith(null, { mcpCall: () => Promise.resolve("what" as unknown as object) }),
  );
  assertEquals(nonsense, [null]);
});
