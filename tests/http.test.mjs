import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyStatus, parseRetryAfter, httpSender, sfString, entityTag } from "../src/http.js";

test("classifies answers", () => {
  for (const s of [200, 201, 204, 299]) assert.equal(classifyStatus(s), "done", s);
  for (const s of [409, 412]) assert.equal(classifyStatus(s), "conflict", s);
  for (const s of [408, 425, 429, 500, 502, 503, 504, 599]) assert.equal(classifyStatus(s), "retry", s);
  for (const s of [300, 301, 302, 303, 304, 307, 308, 401, 407]) assert.equal(classifyStatus(s), "paused", s);
  for (const s of [400, 403, 404, 405, 410, 413, 415, 422, 428]) assert.equal(classifyStatus(s), "rejected", s);
});

test("reads Retry-After in seconds or as a date, capped at a day", () => {
  const now = Date.parse("2026-12-11T10:00:00Z");
  assert.equal(parseRetryAfter("120", now), 120_000);
  assert.equal(parseRetryAfter(" 0 ", now), 0);
  assert.equal(parseRetryAfter("Fri, 11 Dec 2026 10:01:00 GMT", now), 60_000);
  assert.equal(parseRetryAfter("Fri, 11 Dec 2026 09:00:00 GMT", now), 0);
  assert.equal(parseRetryAfter("999999999", now), 86_400_000);
  assert.equal(parseRetryAfter("soon", now), null);
  assert.equal(parseRetryAfter("-5", now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

test("Structured Field strings are quoted and escaped", () => {
  assert.equal(sfString("abc-123"), '"abc-123"');
  assert.equal(sfString('a"b\\c'), '"a\\"b\\\\c"');
  assert.throws(() => sfString("é"), TypeError);
  assert.throws(() => sfString("a\nb"), TypeError);
});

function recorder(response) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (response instanceof Error) throw response;
    return typeof response === "function" ? response() : response;
  };
  return { calls, fetch };
}

const entry = { key: "8e03978e-40d5-43e8-bc93-6894a57f9324", method: "PUT", url: "/api/products/p1", body: { price: 900 }, baseVersion: 3 };

test("sends JSON with Idempotency-Key and If-Match", async () => {
  const { calls, fetch } = recorder(new Response('{"ok":true}', { status: 200 }));
  const send = httpSender({ fetch, base: "http://127.0.0.1:8094/pos/", headers: { authorization: "Bearer test-token" } });
  const result = await send(entry);
  assert.deepEqual(result, { outcome: "done", status: 200, body: { ok: true } });
  const [{ url, init }] = calls;
  assert.equal(url, "http://127.0.0.1:8094/api/products/p1");
  assert.equal(init.method, "PUT");
  assert.equal(init.body, '{"price":900}');
  assert.equal(init.headers.get("idempotency-key"), `"${entry.key}"`);
  assert.equal(init.headers.get("if-match"), '"3"');
  assert.equal(init.headers.get("content-type"), "application/json");
  assert.equal(init.headers.get("authorization"), "Bearer test-token");
  assert.ok(init.signal instanceof AbortSignal);
});

test("no body and no version: no content-type and no If-Match; headers can be a function", async () => {
  const { calls, fetch } = recorder(new Response(null, { status: 204 }));
  let n = 0;
  const send = httpSender({ fetch, base: "http://127.0.0.1/", headers: () => ({ "x-try": String(++n) }) });
  assert.deepEqual(await send({ key: "k", method: "DELETE", url: "/api/x/1", baseVersion: null }), { outcome: "done", status: 204, body: null });
  const h = calls[0].init.headers;
  assert.equal(h.get("content-type"), null);
  assert.equal(h.get("if-match"), null);
  assert.equal(h.get("x-try"), "1");
  assert.equal(calls[0].init.body, undefined);
});

test("a conflict returns the server's body", async () => {
  const { fetch } = recorder(new Response('{"product":{"version":4}}', { status: 412 }));
  const r = await httpSender({ fetch, base: "http://127.0.0.1/" })(entry);
  assert.deepEqual(r, { outcome: "conflict", status: 412, body: { product: { version: 4 } } });
});

test("retry answers carry Retry-After; text bodies are kept short", async () => {
  const long = "x".repeat(100_000);
  const { fetch } = recorder(new Response(long, { status: 503, headers: { "retry-after": "30" } }));
  const r = await httpSender({ fetch, base: "http://127.0.0.1/" })(entry);
  assert.equal(r.outcome, "retry");
  assert.equal(r.retryAfterMs, 30_000);
  assert.equal(r.body.length, 64 * 1024);
});

test("no answer at all is a network retry; a timeout is named", async () => {
  const net = await httpSender({ fetch: recorder(new TypeError("fetch failed")).fetch, base: "http://127.0.0.1/" })(entry);
  assert.deepEqual(net, { outcome: "retry", network: true, error: "network" });
  const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
  const late = await httpSender({ fetch: recorder(timeout).fetch, base: "http://127.0.0.1/" })(entry);
  assert.equal(late.error, "timeout");
});

test("a body that cannot be read counts as no body", async () => {
  const broken = { status: 500, headers: new Headers(), text: async () => { throw new Error("cut"); } };
  const r = await httpSender({ fetch: async () => broken, base: "http://127.0.0.1/" })(entry);
  assert.deepEqual(r, { outcome: "retry", status: 500, body: null, retryAfterMs: null });
});

test("redirects are never followed: a sign-in redirect pauses the write instead of counting as sent", async () => {
  const { calls, fetch } = recorder({ type: "opaqueredirect", status: 0, redirected: false, headers: new Headers() });
  const r = await httpSender({ fetch, base: "http://127.0.0.1/" })(entry);
  assert.equal(calls[0].init.redirect, "manual");
  assert.deepEqual(r, { outcome: "paused", status: 302, body: null, error: "redirect" });
  // A fetch that followed a redirect anyway (a wrapper, an old polyfill) is not trusted either.
  const res = new Response("<form>sign in</form>", { status: 200 });
  Object.defineProperty(res, "redirected", { value: true });
  const r2 = await httpSender({ fetch: async () => res, base: "http://127.0.0.1/" })(entry);
  assert.equal(r2.outcome, "paused");
});

test("401 pauses the write; the key is not changed", async () => {
  const { fetch } = recorder(new Response("{}", { status: 401 }));
  const r = await httpSender({ fetch, base: "http://127.0.0.1/" })(entry);
  assert.equal(r.outcome, "paused");
  assert.equal(r.status, 401);
});

test("If-Match keeps an entity tag as given, weak tags included; bare tokens are quoted", async () => {
  assert.equal(entityTag(3), '"3"');
  assert.equal(entityTag("abc-1"), '"abc-1"');
  assert.equal(entityTag('"3"'), '"3"');
  assert.equal(entityTag('W/"3"'), 'W/"3"');
  assert.throws(() => entityTag("a b"), TypeError);
  assert.throws(() => entityTag('a"b'), TypeError);
  const { calls, fetch } = recorder(new Response("{}", { status: 200 }));
  await httpSender({ fetch, base: "http://127.0.0.1/" })({ ...entry, baseVersion: 'W/"7"' });
  assert.equal(calls[0].init.headers.get("if-match"), 'W/"7"');
  const bad = await httpSender({ fetch, base: "http://127.0.0.1/" })({ ...entry, baseVersion: "a b" });
  assert.deepEqual(bad, { outcome: "rejected", error: "baseVersion" });
  assert.equal(calls.length, 1, "a write with a broken version is not sent");
});
