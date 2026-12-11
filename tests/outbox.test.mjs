import { test } from "node:test";
import assert from "node:assert/strict";
import { createOutbox, OutboxError, backoffDelay, DEFAULTS } from "../src/outbox.js";
import { memoryStore } from "../src/memory-store.js";
import { fakeClock, fakeServer, counter } from "./helpers.mjs";

function setup(options = {}) {
  const now = fakeClock();
  const server = fakeServer();
  const store = options.store ?? memoryStore();
  let changes = 0;
  const outbox = createOutbox({ store, send: server.send, now, random: () => 0.5, uuid: counter("u"), onChange: () => changes++, ...options });
  return { outbox, server, now, store, changes: () => changes };
}

test("a write is saved first, then sent once, then removed", async () => {
  const { outbox, server, changes } = setup();
  const entry = await outbox.add({ url: "/api/sales", body: { items: [{ id: "p1", qty: 2 }] } });
  assert.equal(entry.state, "pending");
  assert.equal(entry.method, "POST");
  assert.equal(entry.group, "/api/sales");
  assert.notEqual(entry.id, entry.key);
  assert.equal((await outbox.list()).length, 1);
  assert.deepEqual(await outbox.flush(), { sent: 1, retry: 0, conflict: 0, rejected: 0, paused: 0, lost: 0 });
  assert.equal(server.applied.length, 1);
  assert.equal(server.applied[0].key, entry.key);
  assert.deepEqual(await outbox.list(), []);
  assert.ok(changes() >= 3);
});

test("writes are sent in the order they were made", async () => {
  const { outbox, server } = setup();
  for (let i = 1; i <= 5; i++) await outbox.add({ url: `/api/x/${i % 2}`, body: { i } });
  await outbox.flush();
  assert.deepEqual(server.applied.map((a) => a.body.i), [1, 2, 3, 4, 5]);
});

test("offline: nothing is lost, and the same key is reused when the connection returns", async () => {
  const { outbox, server, now } = setup();
  const entry = await outbox.add({ url: "/api/sales", body: { n: 1 } });
  await outbox.add({ url: "/api/other", body: { n: 2 } });
  server.script.push("network");
  const first = await outbox.flush();
  assert.equal(first.retry, 1);
  assert.equal(first.sent, 0, "stops after a network error instead of trying the rest");
  assert.equal(server.calls.length, 1);
  const [waiting] = await outbox.list();
  assert.equal(waiting.attempts, 1);
  assert.equal(waiting.lastError, "network");
  assert.ok(waiting.nextAt > now());
  assert.equal(waiting.lease, null);
  // Not due yet: the first is held back; the second belongs to another group and goes.
  const early = await outbox.flush();
  assert.equal(early.sent, 1);
  now.advance(10 * 60_000);
  assert.equal((await outbox.flush()).sent, 1);
  assert.equal(server.calls[0].key, entry.key);
  assert.equal(server.calls.at(-1).key, entry.key);
  assert.equal(server.applied.length, 2);
});

test("an answer lost after the server applied the write does not make a duplicate", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ url: "/api/sales", body: { items: 1 } });
  server.script.push({ apply: true, lose: true });
  assert.equal((await outbox.flush()).retry, 1);
  now.advance(60_000);
  assert.equal((await outbox.flush()).sent, 1);
  assert.equal(server.calls.length, 2);
  assert.equal(server.applied.length, 1, "applied once although sent twice");
});

test("a later write to the same resource never overtakes an earlier one", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 1 } });
  await outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 2 } });
  await outbox.add({ method: "PUT", url: "/api/products/p2", body: { price: 3 } });
  server.script.push({ outcome: "retry", status: 503 });
  const r = await outbox.flush();
  assert.equal(r.retry, 1);
  assert.equal(r.sent, 1, "p2 is independent");
  assert.deepEqual(server.applied.map((a) => a.body.price), [3]);
  now.advance(60_000);
  await outbox.flush();
  assert.deepEqual(server.applied.map((a) => a.body.price), [3, 1, 2]);
});

test("a conflict is kept with the server's answer and blocks its group, not others", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 900 }, baseVersion: 3 });
  await outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 950 } });
  await outbox.add({ url: "/api/sales", body: { x: 1 } });
  server.script.push({ outcome: "conflict", status: 412, body: { product: { version: 4, price: 800 } } });
  const r = await outbox.flush();
  assert.equal(r.conflict, 1);
  assert.equal(r.sent, 1);
  const list = await outbox.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, a.id);
  assert.equal(list[0].state, "conflict");
  assert.equal(list[0].lastStatus, 412);
  assert.deepEqual(list[0].answer, { product: { version: 4, price: 800 } });
  assert.equal(list[1].state, "pending");
  // Flushing again never resends a conflict by itself.
  await outbox.flush();
  assert.equal(server.calls.length, 2);
  assert.equal((await outbox.summary()).conflicts, 1);
});

test("resolve retry: sends again with a new key and the server's version", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 900 }, baseVersion: 3 });
  server.script.push({ outcome: "conflict", status: 412, body: {} });
  await outbox.flush();
  const again = await outbox.resolve(a.id, { action: "retry", baseVersion: 4 });
  assert.notEqual(again.key, a.key);
  assert.equal(again.baseVersion, 4);
  assert.equal(again.state, "pending");
  assert.equal(again.attempts, 0);
  assert.equal(again.answer, null);
  await outbox.flush();
  assert.equal(server.applied.length, 1);
  assert.equal(server.applied[0].key, again.key);
  assert.deepEqual(await outbox.list(), []);
});

test("resolve retry can change the body; discard removes the entry", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ url: "/api/sales", body: { qty: 5 } });
  const b = await outbox.add({ url: "/api/other", body: { qty: 1 } });
  server.script.push({ outcome: "rejected", status: 400, body: { error: "qty" } }, { outcome: "rejected", status: 403 });
  await outbox.flush();
  assert.deepEqual((await outbox.list()).map((e) => e.state), ["rejected", "rejected"]);
  await outbox.resolve(a.id, { action: "retry", body: { qty: 4 } });
  assert.equal(await outbox.resolve(b.id, { action: "discard" }), null);
  await outbox.flush();
  assert.deepEqual(server.applied.map((x) => x.body), [{ qty: 4 }]);
});

test("resolve refuses unknown actions, unknown ids and an entry being sent", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ url: "/api/sales", body: {} });
  await assert.rejects(outbox.resolve(a.id, { action: "overwrite" }), (e) => e instanceof OutboxError && e.code === "action");
  await assert.rejects(outbox.resolve("nope", { action: "discard" }), (e) => e.code === "missing");
  const release = server.hold();
  const flushing = outbox.flush();
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(outbox.resolve(a.id, { action: "discard" }), (e) => e.code === "busy");
  release();
  await flushing;
});

test("a send that throws is retried later, not lost", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ url: "/api/sales", body: {} });
  server.script.push("throw");
  const r = await outbox.flush();
  assert.equal(r.retry, 1);
  assert.equal((await outbox.list())[0].lastError, "boom");
  now.advance(60_000);
  assert.equal((await outbox.flush()).sent, 1);
});

test("an unknown outcome counts as retry", async () => {
  const { outbox, server } = setup();
  await outbox.add({ url: "/api/sales", body: {} });
  server.script.push({ outcome: "maybe" });
  assert.equal((await outbox.flush()).retry, 1);
  assert.equal((await outbox.list()).length, 1);
});

test("Retry-After from the server sets the next try", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ url: "/api/sales", body: {} });
  server.script.push({ outcome: "retry", status: 429, retryAfterMs: 120_000 });
  await outbox.flush();
  assert.equal((await outbox.list())[0].nextAt, now() + 120_000);
  now.advance(119_000);
  assert.equal((await outbox.flush()).sent, 0);
  now.advance(1_000);
  assert.equal((await outbox.flush()).sent, 1);
});

test("backoff grows, has jitter and a ceiling", () => {
  assert.equal(backoffDelay(1, {}, () => 0), 1000);
  assert.equal(backoffDelay(1, {}, () => 1), 2000);
  assert.equal(backoffDelay(3, {}, () => 1), 8000);
  assert.equal(backoffDelay(50, {}, () => 1), DEFAULTS.maxDelayMs);
  assert.equal(backoffDelay(50, {}, () => 0), DEFAULTS.maxDelayMs / 2);
  assert.equal(backoffDelay(0, { baseDelayMs: 100 }, () => 1), 100);
});

test("checks what it is given", async () => {
  const { outbox } = setup({ maxEntries: 2, maxBodyBytes: 20 });
  await assert.rejects(outbox.add({ method: "GET", url: "/x" }), (e) => e.code === "method");
  await assert.rejects(outbox.add({ url: "" }), (e) => e.code === "url");
  await assert.rejects(outbox.add({ url: "/x", body: () => 1 }), (e) => e.code === "body");
  await assert.rejects(outbox.add({ url: "/x", body: "é".repeat(20) }), (e) => e.code === "tooLarge");
  await outbox.add({ method: "delete", url: "/x/1" });
  await outbox.add({ url: "/x", body: { a: 1 } });
  await assert.rejects(outbox.add({ url: "/x" }), (e) => e.code === "full");
  assert.throws(() => createOutbox({ send() {} }), TypeError);
  assert.throws(() => createOutbox({ store: memoryStore() }), TypeError);
});

test("the stored body is exactly what will be sent (JSON round trip)", async () => {
  const { outbox, server } = setup();
  const when = new Date("2026-12-11T10:00:00Z");
  const e = await outbox.add({ url: "/x", body: { when, skip: undefined } });
  assert.deepEqual(e.body, { when: "2026-12-11T10:00:00.000Z" });
  await outbox.flush();
  assert.deepEqual(server.applied[0].body, { when: "2026-12-11T10:00:00.000Z" });
});

test("summary counts waiting, conflicts, refused, next try and the oldest write", async () => {
  const { outbox, server, now } = setup();
  const t0 = now();
  await outbox.add({ url: "/a", body: {} });
  now.advance(1000);
  await outbox.add({ url: "/b", body: {} });
  await outbox.add({ url: "/c", body: {} });
  server.script.push({ outcome: "conflict", status: 409 }, { outcome: "rejected", status: 422 }, { outcome: "retry", status: 500, retryAfterMs: 5000 });
  await outbox.flush();
  const s = await outbox.summary();
  assert.deepEqual(s, { total: 3, pending: 1, sending: 0, conflicts: 1, rejected: 1, paused: 0, nextAt: now() + 5000, oldest: t0, network: false });
});

test("summary.network says whether the last try got no answer", async () => {
  const { outbox, server } = setup();
  assert.equal((await outbox.summary()).network, null);
  await outbox.add({ url: "/a", body: {} });
  server.script.push("network");
  await outbox.flush();
  assert.equal((await outbox.summary()).network, true);
});

test("flush calls in one tab share one run", async () => {
  const { outbox, server } = setup();
  await outbox.add({ url: "/a", body: {} });
  const release = server.hold();
  const one = outbox.flush();
  const two = outbox.flush();
  assert.equal(one, two);
  release();
  assert.equal((await one).sent, 1);
  assert.equal(server.calls.length, 1);
});

test("survives a reload: a new outbox on the same store continues", async () => {
  const store = memoryStore();
  const { outbox: first, server } = setup({ store });
  await first.add({ url: "/a", body: { n: 1 } });
  await first.add({ url: "/a", body: { n: 2 } });
  const second = createOutbox({ store, send: server.send, uuid: counter("v") });
  const e = await second.add({ url: "/a", body: { n: 3 } });
  assert.equal(e.seq, 3);
  await second.flush();
  assert.deepEqual(server.applied.map((a) => a.body.n), [1, 2, 3]);
});

test("a custom group orders writes across URLs", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ url: "/api/orders", body: { n: 1 }, group: "order-7" });
  await outbox.add({ url: "/api/orders/7/lines", body: { n: 2 }, group: "order-7" });
  server.script.push("throw");
  await outbox.flush();
  assert.equal(server.applied.length, 0, "the second waits for the first");
  now.advance(60_000);
  await outbox.flush();
  assert.deepEqual(server.applied.map((a) => a.body.n), [1, 2]);
});

test("flush({ soon }) tries at once what waits only for the network, not what the server delayed", async () => {
  const { outbox, server } = setup();
  await outbox.add({ url: "/a", body: { n: 1 } });
  await outbox.add({ url: "/b", body: { n: 2 } });
  server.script.push("network");
  await outbox.flush();
  assert.equal((await outbox.flush()).sent, 1, "/b goes, /a waits for its time");
  assert.equal((await outbox.flush()).sent, 0);
  assert.equal((await outbox.flush({ soon: true })).sent, 1, "the connection is back: /a goes now");
  await outbox.add({ url: "/c", body: {} });
  server.script.push({ outcome: "retry", status: 503, retryAfterMs: 60_000 });
  await outbox.flush();
  assert.equal((await outbox.flush({ soon: true })).sent, 0, "the server asked to wait");
});

test("one run tries each write at most once, even with soon", async () => {
  const { outbox, server } = setup();
  await outbox.add({ url: "/a", body: {} });
  server.script.push("throw", "throw", "throw");
  const r = await outbox.flush({ soon: true });
  assert.equal(r.retry, 1);
  assert.equal(server.calls.length, 1);
});

test("409 right after a try without an answer means 'still running': asked again, then a conflict", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ url: "/api/sales", body: {} });
  const busy = { outcome: "conflict", status: 409, body: { error: "in progress" } };
  server.script.push("network", busy, busy, busy, busy);
  for (let i = 0; i < 4; i++) {
    await outbox.flush();
    now.advance(10 * 60_000);
  }
  let [e] = await outbox.list();
  assert.equal(e.state, "pending", "three 409s after a timeout are retried");
  assert.equal(e.lastError, "still running");
  await outbox.flush();
  [e] = await outbox.list();
  assert.equal(e.state, "conflict", "the fourth is a real conflict");
  assert.equal(server.calls.length, 5);
  assert.ok(server.calls.every((c) => c.key === e.key));
});

test("409 on a first try is a conflict at once", async () => {
  const { outbox, server } = setup();
  await outbox.add({ url: "/api/sales", body: {} });
  server.script.push({ outcome: "conflict", status: 409 });
  assert.equal((await outbox.flush()).conflict, 1);
});

test("a conflict after 'still running' is marked 'may already be applied'; sending it again keeps the key", async () => {
  const { outbox, server, now } = setup();
  await outbox.add({ url: "/api/sales", body: { n: 1 } });
  const busy = { outcome: "conflict", status: 409, body: { error: "in progress" } };
  server.script.push({ apply: true, lose: true }, busy, busy, busy, busy); // applied, answer lost, then "in progress"
  for (let i = 0; i < 5; i++) {
    await outbox.flush();
    now.advance(10 * 60_000);
  }
  const [e] = await outbox.list();
  assert.equal(e.state, "conflict");
  assert.equal(e.maybeApplied, true);
  await assert.rejects(outbox.resolve(e.id, { action: "retry", body: { n: 2 } }), (err) => err.code === "mayBeApplied");
  const again = await outbox.resolve(e.id, { action: "retry" });
  assert.equal(again.key, e.key, "same key: the server can recognise it");
  await outbox.flush();
  assert.equal(server.applied.length, 1, "applied once, not twice");
  assert.equal((await outbox.list()).length, 0);
});

test("after a clear refusal the write gets a new key; maybeApplied is false", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ url: "/api/sales", body: {} });
  server.script.push("network", { outcome: "rejected", status: 400 });
  await outbox.flush();
  await outbox.flush({ soon: true });
  const [e] = await outbox.list();
  assert.equal(e.state, "rejected");
  assert.equal(e.maybeApplied, false);
  const again = await outbox.resolve(e.id, { action: "retry" });
  assert.notEqual(again.key, a.key);
});

test("resolve refuses a write that is still waiting to be sent (the lost-answer case)", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ url: "/api/sales", body: {} });
  server.script.push({ apply: true, lose: true });
  await outbox.flush();
  await assert.rejects(outbox.resolve(a.id, { action: "retry" }), (err) => err.code === "pending");
  await assert.rejects(outbox.resolve(a.id, { action: "discard" }), (err) => err.code === "pending");
  await outbox.flush({ soon: true });
  assert.equal(server.applied.length, 1);
  assert.equal((await outbox.list()).length, 0);
});

test("paused (signed out): the queue stops, keys stay, resume() sends them", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ url: "/a", body: {}, group: "a" });
  const b = await outbox.add({ url: "/b", body: {}, group: "b" });
  server.script.push({ outcome: "paused", status: 401 });
  const counts = await outbox.flush();
  assert.equal(counts.paused, 1);
  assert.equal(server.calls.length, 1, "the rest is not sent while signed out");
  const s = await outbox.summary();
  assert.equal(s.paused, 1);
  assert.equal(s.pending, 1);
  assert.equal(await outbox.resume(), 1);
  await outbox.flush({ soon: true });
  assert.equal((await outbox.list()).length, 0);
  assert.deepEqual(server.applied.map((w) => w.key), [a.key, b.key], "same keys as before the pause");
});

test("a paused write can also be sent again with resolve; its key is kept", async () => {
  const { outbox, server } = setup();
  const a = await outbox.add({ url: "/a", body: {} });
  server.script.push({ outcome: "paused", status: 302, error: "redirect" });
  await outbox.flush();
  const [e] = await outbox.list();
  assert.equal(e.state, "paused");
  assert.equal(e.maybeApplied, true, "a redirect may come after the server applied it");
  assert.equal((await outbox.resolve(e.id, { action: "retry" })).key, a.key);
});

test("a send() that returns nothing is a normal retry, not a stuck lease", async () => {
  for (const bad of [undefined, null, "ok", 42]) {
    const { outbox } = setup({ send: async () => bad });
    await outbox.add({ url: "/api/sales", body: {} });
    const counts = await outbox.flush();
    assert.equal(counts.retry, 1, String(bad));
    const [entry] = await outbox.list();
    assert.equal(entry.state, "pending");
    assert.equal(entry.lease, null, "the lease is given back");
    assert.equal(entry.lastError, "send returned no result");
  }
});
