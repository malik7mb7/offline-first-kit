// The example server, over real HTTP on 127.0.0.1. Requests retry while it starts
// (a refused connection is not a failure).
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createExampleServer, createShop, readKey, allowedHost } from "../example/server.mjs";

const server = createExampleServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
test.after(() => server.close());

function once(path, { method = "GET", host = `127.0.0.1:${port}`, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Retries refused connections a few times. */
export async function call(path, options) {
  for (let i = 0; ; i++) {
    try {
      return await once(path, options);
    } catch (error) {
      if (error.code !== "ECONNREFUSED" || i >= 20) throw error;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

const json = (body, extra = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });

test("serves the page and the kit with a strict policy", async () => {
  const page = await call("/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"], /^text\/html/);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.match(page.headers["content-security-policy"], /connect-src 'self'/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  for (const path of ["/index.html", "/app.js", "/styles.css", "/sw.js", "/src/outbox.js", "/src/sw-cache.js"]) {
    assert.equal((await call(path)).status, 200, path);
  }
  assert.equal((await call("/sw.js")).headers["cache-control"], "no-cache");
});

test("serves nothing else", async () => {
  for (const path of ["/package.json", "/server.mjs", "/example/server.mjs", "/tests/helpers.mjs", "/src/../package.json", "/src/%2e%2e/package.json", "/.git/config", "/scripts/build-manifest.mjs", "/offline.config.json"]) {
    assert.equal((await call(path)).status, 404, path);
  }
  assert.equal((await call("/", { method: "POST" })).status, 404);
});

test("answers only to its own name or 127.0.0.1 on its port", async () => {
  assert.equal((await call("/", { host: `offline-first-kit.localhost:${port}` })).status, 200);
  for (const host of ["evil.example", `evil.example:${port}`, `localhost:${port}`, `127.0.0.1:${port + 1}`, "offline-first-kit.localhost"]) {
    const r = await call("/", { host });
    assert.equal(r.status, 421, host);
    assert.ok(!r.text.includes("<html"), host);
  }
  assert.equal(allowedHost(undefined, port), false);
});

test("a sale with the same key is applied once, and replayed", async () => {
  const before = (await call("/api/products")).json().find((p) => p.id === "p2").stock;
  const sale = json({ items: [{ id: "p2", qty: 2 }] }, { "idempotency-key": '"sale-key-1"' });
  const first = await call("/api/sales", { method: "POST", ...sale });
  assert.equal(first.status, 201);
  assert.equal(first.json().total, 700);
  const again = await call("/api/sales", { method: "POST", ...sale });
  assert.equal(again.status, 201);
  assert.equal(again.headers["idempotency-replayed"], "true");
  assert.deepEqual(again.json(), first.json());
  const after = (await call("/api/products")).json().find((p) => p.id === "p2").stock;
  assert.equal(after, before - 2);
});

test("the same key with another body is refused (422); no key is refused (400)", async () => {
  await call("/api/sales", { method: "POST", ...json({ items: [{ id: "p3", qty: 1 }] }, { "idempotency-key": '"sale-key-2"' }) });
  const other = await call("/api/sales", { method: "POST", ...json({ items: [{ id: "p3", qty: 5 }] }, { "idempotency-key": '"sale-key-2"' }) });
  assert.equal(other.status, 422);
  assert.equal((await call("/api/sales", { method: "POST", ...json({ items: [{ id: "p3", qty: 1 }] }) })).status, 400);
});

test("selling more than the stock is a conflict with the current stock", async () => {
  const r = await call("/api/sales", { method: "POST", ...json({ items: [{ id: "p1", qty: 999 }] }, { "idempotency-key": '"big"' }) });
  assert.equal(r.status, 409);
  assert.equal(r.json().error, "stock");
  assert.equal(r.json().products[0].id, "p1");
});

test("a price change based on an old version is refused with 412 and the current product", async () => {
  const p = (await call("/api/products")).json().find((x) => x.id === "p4");
  const ok = await call("/api/products/p4", { method: "PUT", ...json({ price: 800 }, { "idempotency-key": '"price-1"', "if-match": `"${p.version}"` }) });
  assert.equal(ok.status, 200);
  assert.equal(ok.json().version, p.version + 1);
  assert.equal(ok.headers.etag, `"${p.version + 1}"`);
  const stale = await call("/api/products/p4", { method: "PUT", ...json({ price: 900 }, { "idempotency-key": '"price-2"', "if-match": `"${p.version}"` }) });
  assert.equal(stale.status, 412);
  assert.equal(stale.json().product.price, 800);
  // The first change, retried with its key, is not a conflict: it is replayed.
  const retried = await call("/api/products/p4", { method: "PUT", ...json({ price: 800 }, { "idempotency-key": '"price-1"', "if-match": `"${p.version}"` }) });
  assert.equal(retried.status, 200);
  assert.equal(retried.headers["idempotency-replayed"], "true");
  assert.equal((await call("/api/products/p4", { method: "PUT", ...json({ price: 900 }, { "idempotency-key": '"price-3"' }) })).status, 428);
});

test("bad input is refused", async () => {
  const k = (n) => ({ "idempotency-key": `"bad-${n}"` });
  const cases = [
    ["/api/sales", "POST", "{nope", k(1), 400],
    ["/api/sales", "POST", JSON.stringify({ items: [] }), k(2), 400],
    ["/api/sales", "POST", JSON.stringify({ items: [{ id: "zz", qty: 1 }] }), k(3), 400],
    ["/api/sales", "POST", JSON.stringify({ items: [{ id: "p1", qty: 1.5 }] }), k(4), 400],
    ["/api/products/p1", "PUT", JSON.stringify({ price: -1 }), { ...k(5), "if-match": '"1"' }, 400],
    ["/api/products/zz", "PUT", JSON.stringify({ price: 1 }), { ...k(6), "if-match": '"1"' }, 404],
    ["/api/nothing", "POST", "{}", k(7), 404],
    ["/api/sales", "POST", "x".repeat(70_000), k(8), 413],
  ];
  for (const [path, method, body, headers, status] of cases) {
    assert.equal((await call(path, { method, body, headers: { "content-type": "application/json", ...headers } })).status, status, `${method} ${path} ${body.slice(0, 30)}`);
  }
});

test("reads Idempotency-Key as a Structured Field string", () => {
  assert.equal(readKey('"abc"'), "abc");
  assert.equal(readKey(' "a\\"b" '), 'a"b');
  assert.equal(readKey("abc"), null);
  assert.equal(readKey('""'), null);
  assert.equal(readKey(undefined), null);
  assert.equal(readKey(`"${"x".repeat(256)}"`), null);
});

test("the shop lists the made-up products", () => {
  const shop = createShop();
  const r = shop.handle("GET", "/api/products", {}, "");
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 4);
});

test("the demo switches: server down, and a lost answer", async () => {
  const s = createExampleServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const p = s.address().port;
  const ask = (path, options = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: p, path, method: options.method ?? "GET", headers: { host: `127.0.0.1:${p}`, ...(options.headers ?? {}) } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject);
      req.end(options.body);
    });
  try {
    const JSON_TYPE = { "content-type": "application/json" };
    const form = await ask("/api/_demo", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ down: true }) });
    assert.equal(form.status, 415, "only JSON: a cross-site form cannot flip the switches");
    assert.equal(s.demo.down, false);
    await ask("/api/_demo", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ down: true }) });
    await assert.rejects(ask("/api/products"), /socket hang up|ECONNRESET/);
    await ask("/api/_demo", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ down: false, dropNextAnswer: true }) });
    await assert.rejects(ask("/api/sales", { method: "POST", headers: { "idempotency-key": '"lost-1"' }, body: JSON.stringify({ items: [{ id: "p1", qty: 1 }] }) }), /socket hang up|ECONNRESET/);
    assert.equal(s.shop.sales.length, 1, "the write was applied although the answer was lost");
    const retry = await ask("/api/sales", { method: "POST", headers: { "idempotency-key": '"lost-1"' }, body: JSON.stringify({ items: [{ id: "p1", qty: 1 }] }) });
    assert.equal(retry.status, 201);
    assert.equal(s.shop.sales.length, 1);
    assert.equal((await ask("/api/_demo", { method: "POST", headers: JSON_TYPE, body: "not json" })).status, 200);
  } finally {
    s.close();
  }
});
