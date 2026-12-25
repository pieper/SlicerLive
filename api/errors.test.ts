// The error helpers are what make a wrong script cheap to fix: check the messages name the fix.
import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@1";
import { nearest, num, oneOf, options, ras, sealed, SlError } from "./errors.ts";

Deno.test("sealed: unknown names throw with the nearest real one", () => {
  let w = 1;
  const h = sealed({ get window() { return w; }, set window(x: number) { w = x; }, dims: [1, 2, 3], reset() {} }, "sl.volume");
  h.window = 5;
  assertEquals(h.window, 5);
  // deno-lint-ignore no-explicit-any
  const any = h as any;
  const e = assertThrows(() => { any.windw = 3; }, SlError);
  assertStringIncludes(e.message, 'Did you mean "window"?');
  assertStringIncludes(e.message, "window, dims, reset");
  assertThrows(() => any.widnow, SlError, 'Did you mean "window"?');
  assertThrows(() => { any.dims = [0, 0, 0]; }, SlError, "read-only");
  assertThrows(() => { any.reset = 1; }, SlError, "is a method");
  assertEquals(w, 5);
});

Deno.test("sealed handles can be awaited and serialized", async () => {
  const h = sealed({ a: 1 }, "x");
  assertEquals(await h, h);
  assertEquals(JSON.stringify(h), '{"a":1}');
});

Deno.test("argument checks list what is valid", () => {
  assertEquals(oneOf("zoom", ["scroll", "zoom"], "sl.tool"), "zoom");
  assertThrows(() => oneOf("zom", ["scroll", "zoom"], "sl.tool"), SlError, 'Did you mean "zoom"? Use one of: scroll, zoom.');
  assertThrows(() => num("1", "opacity"), SlError, "must be a number");
  assertThrows(() => num(2, "opacity", 0, 1), SlError, "between 0 and 1");
  assertThrows(() => ras([1, 2], "p"), SlError, "[r, a, s]");
  assertEquals(ras([1, 2, 3], "p"), [1, 2, 3]);
  assertThrows(() => options({ lable: 1 }, ["label"], "sl.view options"), SlError, 'Did you mean "label"?');
  assertEquals(nearest("coronel", ["axial", "coronal"]), "coronal");
  assertEquals(nearest("xyz", ["axial", "coronal"]), null);
});
