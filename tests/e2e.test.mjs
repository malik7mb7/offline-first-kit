// The outbox and the fetch sender against the example server, over real HTTP on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createExampleServer } from "../example/server.mjs";
import { createOutbox } from "../src/outbox.js";
import { memoryStore } from "../src/memory-store.js";
import { httpSender } from "../src/http.js";
import { fakeClock } from "./helpers.mjs";

async function listen(server) {
  for (let i = 0; ; i++) {
    try {
      await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      return server.address().port;
    } catch (error) {
      if (i >= 5) throw error;
    }
  }
}

/** A port on which nothing listens: connections are refused. */
async function deadPort() {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

function device(port, now = fakeClock()) {
  const outbox = createOutbox({ store: memoryStore(), send: httpSender({ base: `http://127.0.0.1:${port}/`, timeoutMs: 5000 }), now });
  return { outbox, now };
}

test("offline (connection refused): the sale waits, nothing is lost", async () => {
  const { outbox } = device(await deadPort());
  await outbox.add({ url: "/api/sales", body: { items: [{ id: "p1", qty: 1 }] } });
  const r = await outbox.flush();
  assert.equal(r.retry, 1);
  const s = await outbox.summary();
  assert.equal(s.pending, 1);
  assert.equal(s.network, true);
});

test("server back: queued sales are sent in order, once each", async () => {
  const server = createExampleServer();
  const port = await listen(server);
  try {
    server.demo.down = true;
    const { outbox, now } = device(port);
    await outbox.add({ url: "/api/sales", body: { items: [{ id: "p1", qty: 1 }] } });
    await outbox.add({ url: "/api/sales", body: { items: [{ id: "p2", qty: 3 }] } });
    assert.equal((await outbox.flush()).retry, 1);
    assert.equal(server.shop.sales.length, 0);
    server.demo.down = false;
    now.advance(60_000);
    assert.equal((await outbox.flush()).sent, 2);
    assert.deepEqual(server.shop.sales.map((s) => s.items[0].id), ["p1", "p2"]);
  } finally {
    server.close();
  }
});

test("the answer is lost after the sale was recorded: the retry does not sell twice", async () => {
  const server = createExampleServer();
  const port = await listen(server);
  try {
    const { outbox, now } = device(port);
    await outbox.add({ url: "/api/sales", body: { items: [{ id: "p3", qty: 4 }] } });
    server.demo.dropNextAnswer = true;
    assert.equal((await outbox.flush()).retry, 1);
    assert.equal(server.shop.sales.length, 1);
    now.advance(60_000);
    assert.equal((await outbox.flush()).sent, 1);
    assert.equal(server.shop.sales.length, 1);
    assert.equal(server.shop.products.get("p3").stock, 96);
  } finally {
    server.close();
  }
});

test("two devices change the same price offline: the second gets a conflict, not an overwrite", async () => {
  const server = createExampleServer();
  const port = await listen(server);
  try {
    const a = device(port);
    const b = device(port);
    const version = server.shop.products.get("p1").version;
    await a.outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 1600 }, baseVersion: version });
    await b.outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 1450 }, baseVersion: version });
    assert.equal((await a.outbox.flush()).sent, 1);
    assert.equal((await b.outbox.flush()).conflict, 1);
    assert.equal(server.shop.products.get("p1").price, 1600, "not overwritten");
    const [entry] = await b.outbox.list();
    assert.equal(entry.state, "conflict");
    assert.equal(entry.lastStatus, 412);
    assert.equal(entry.answer.product.price, 1600);
    // The user of device B decides to keep their price, knowing the server's.
    await b.outbox.resolve(entry.id, { action: "retry", baseVersion: entry.answer.product.version });
    assert.equal((await b.outbox.flush()).sent, 1);
    assert.equal(server.shop.products.get("p1").price, 1450);
  } finally {
    server.close();
  }
});

test("selling more than the stock is reported, and can be discarded", async () => {
  const server = createExampleServer();
  const port = await listen(server);
  try {
    const { outbox } = device(port);
    const e = await outbox.add({ url: "/api/sales", body: { items: [{ id: "p1", qty: 21 }] } });
    assert.equal((await outbox.flush()).conflict, 1);
    const [entry] = await outbox.list();
    assert.equal(entry.answer.error, "stock");
    assert.equal(entry.answer.products[0].stock, 20);
    await outbox.resolve(e.id, { action: "discard" });
    assert.deepEqual(await outbox.list(), []);
    assert.equal(server.shop.sales.length, 0);
  } finally {
    server.close();
  }
});
