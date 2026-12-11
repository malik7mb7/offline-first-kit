// The example's point-of-sale rules (example/pos.js), with the real example server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createExampleServer, sampleProducts } from "../example/server.mjs";
import { queuedView, saleWrite, priceWrite, joinList, cartStore } from "../example/pos.js";
import { createOutbox } from "../src/outbox.js";
import { memoryStore } from "../src/memory-store.js";
import { httpSender } from "../src/http.js";

async function serve(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}/`;
}

test("two price changes made offline follow each other instead of conflicting", async () => {
  const server = createExampleServer();
  const base = await serve(server);
  try {
    const products = sampleProducts();
    const outbox = createOutbox({ store: memoryStore(), send: httpSender({ base }) });
    await outbox.add(priceWrite(products, await outbox.list(), "p1", 1600));
    await outbox.add(priceWrite(products, await outbox.list(), "p1", 1700));
    const counts = await outbox.flush();
    assert.equal(counts.sent, 2, JSON.stringify(await outbox.list()));
    const list = await (await fetch(`${base}api/products`, { headers: { host: new URL(base).host } })).json();
    assert.equal(list.find((p) => p.id === "p1").price, 1700);
  } finally {
    server.close();
  }
});

test("a change made after someone else's still conflicts (nothing is overwritten)", () => {
  const products = [{ id: "p1", price: 1500, version: 1, stock: 3, name: {} }];
  assert.equal(priceWrite(products, [], "p1", 1600).baseVersion, 1);
  const queued = [{ method: "PUT", url: "/api/products/p1", body: { price: 1600 }, baseVersion: 1, state: "pending" }];
  assert.equal(priceWrite(products, queued, "p1", 1700).baseVersion, 2);
  const inConflict = [{ ...queued[0], state: "conflict" }];
  assert.equal(priceWrite(products, inConflict, "p1", 1700).baseVersion, 1, "a change in conflict is not built upon");
});

test("each sale is its own group: one refused sale does not hold back the next", async () => {
  const a = saleWrite(new Map([["p1", 1]]), "s1");
  const b = saleWrite(new Map([["p2", 2]]), "s2");
  assert.deepEqual(a, { method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 1 }] }, group: "sale:s1" });
  assert.notEqual(a.group, b.group);
  const results = [{ outcome: "rejected", status: 400 }, { outcome: "done", status: 201 }];
  const outbox = createOutbox({ store: memoryStore(), send: async () => results.shift() });
  await outbox.add(a);
  await outbox.add(b);
  const counts = await outbox.flush();
  assert.equal(counts.rejected, 1);
  assert.equal(counts.sent, 1);
});

test("the view subtracts queued sales and shows queued prices, ignoring conflicts", () => {
  const products = [{ id: "p1", price: 1500, stock: 10 }];
  const entries = [
    { method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 2 }] }, state: "pending" },
    { method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 5 }] }, state: "rejected" },
    { method: "PUT", url: "/api/products/p1", body: { price: 1800 }, state: "pending" },
  ];
  assert.deepEqual(queuedView(products, entries), [{ id: "p1", price: 1800, stock: 8 }]);
});

test("lists use the Arabic comma in Arabic and a comma in English", () => {
  assert.equal(joinList("ar", ["أ", "ب"]), "أ، ب");
  assert.equal(joinList("en", ["a", "b"]), "a, b");
});

test("the cart survives a reload in the same tab and ignores broken data", () => {
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  const carts = cartStore(storage);
  carts.save(new Map([["p1", 2]]));
  assert.deepEqual([...cartStore(storage).load()], [["p1", 2]]);
  data.set("pos-cart", "not json");
  assert.equal(cartStore(storage).load().size, 0);
  data.set("pos-cart", '[["p1",-1],["p2",1.5],[3,1],["p3",1]]');
  assert.deepEqual([...cartStore(storage).load()], [["p3", 1]]);
  const full = cartStore({ getItem: () => null, setItem: () => { throw new DOMException("full", "QuotaExceededError"); } });
  full.save(new Map([["p1", 1]])); // does not throw
  assert.equal(cartStore(undefined).load().size, 0);
});

test("a redirect to a sign-in page never deletes a write unsent (real HTTP)", async () => {
  let applied = 0;
  const server = createServer((req, res) => {
    if (req.url === "/api/sales") return res.writeHead(302, { location: "/login" }).end();
    if (req.url === "/login") return res.writeHead(200, { "content-type": "text/html" }).end("<form>sign in</form>");
    applied++;
    res.end();
  });
  const base = await serve(server);
  try {
    const outbox = createOutbox({ store: memoryStore(), send: httpSender({ base }) });
    const entry = await outbox.add({ url: "/api/sales", body: { items: [{ id: "p1", qty: 1 }] } });
    const counts = await outbox.flush();
    assert.equal(counts.sent, 0);
    assert.equal(counts.paused, 1);
    const [kept] = await outbox.list();
    assert.equal(kept.state, "paused");
    assert.equal(kept.key, entry.key);
    assert.equal(applied, 0);
  } finally {
    server.close();
  }
});
