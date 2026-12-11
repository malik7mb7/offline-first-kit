// Several tabs sharing one outbox store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOutbox } from "../src/outbox.js";
import { memoryStore } from "../src/memory-store.js";
import { webLock, tabChannel, BUSY } from "../src/tabs.js";
import { fakeClock, fakeServer, counter } from "./helpers.mjs";

/** A minimal Web Locks manager shared by "tabs". */
function fakeLocks() {
  const held = new Set();
  return {
    async request(name, options, callback) {
      if (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        throw new Error("waiting is not needed in these tests");
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

function tabs(n, { lock } = {}) {
  const store = memoryStore();
  const server = fakeServer();
  const now = fakeClock();
  const uuid = counter("k");
  const list = Array.from({ length: n }, (_, i) =>
    createOutbox({ store, send: server.send, now, uuid, owner: `tab-${i + 1}`, random: () => 0, ...(lock ? { lock } : {}) }),
  );
  return { store, server, now, list };
}

test("two tabs replaying at once (no Web Locks): every write is sent exactly once", async () => {
  const { server, list } = tabs(2);
  for (let i = 0; i < 20; i++) await list[i % 2].add({ url: `/api/r/${i % 3}`, body: { i } });
  const [a, b] = await Promise.all(list.map((o) => o.flush()));
  assert.equal(a.sent + b.sent, 20);
  assert.equal(server.calls.length, 20, "no write was sent twice");
  assert.equal(new Set(server.calls.map((c) => c.key)).size, 20);
  // Order inside each resource is kept although two tabs sent them.
  for (const r of [0, 1, 2]) {
    const seen = server.applied.filter((x) => x.url === `/api/r/${r}`).map((x) => x.body.i);
    assert.deepEqual(seen, [...seen].sort((x, y) => x - y));
  }
  assert.deepEqual(await list[0].list(), []);
});

test("five tabs at once: still exactly once", async () => {
  const { server, list } = tabs(5);
  for (let i = 0; i < 30; i++) await list[i % 5].add({ url: `/api/r/${i}`, body: { i } });
  await Promise.all(list.map((o) => o.flush()));
  assert.equal(server.calls.length, 30);
  assert.equal(server.applied.length, 30);
});

test("with Web Locks only one tab replays; the other is told it is busy", async () => {
  const locks = fakeLocks();
  const { server, list } = tabs(2, { lock: webLock("outbox", locks) });
  await list[0].add({ url: "/a", body: {} });
  const release = server.hold();
  const first = list[0].flush();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await list[1].flush(), { busy: true });
  release();
  assert.equal((await first).sent, 1);
  assert.equal(server.calls.length, 1);
});

test("a tab that dies while sending: after the lease another tab resends with the same key", async () => {
  const { server, list, now } = tabs(2);
  const entry = await list[0].add({ url: "/api/sales", body: { n: 1 } });
  const release = server.hold();
  const dying = list[0].flush(); // tab 1 claims the write, then hangs
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await list[1].flush()).sent, 0, "the lease is still valid");
  assert.equal((await list[1].summary()).sending, 1);
  now.advance(31_000); // lease runs out
  assert.equal((await list[1].flush()).sent, 1);
  assert.equal(server.calls.length, 2);
  assert.equal(server.calls[0].key, entry.key);
  assert.equal(server.calls[1].key, entry.key);
  release(); // tab 1 comes back: its answer no longer counts
  const late = await dying;
  assert.equal(late.lost, 1);
  assert.equal(server.applied.length, 1, "the server applied it once");
  assert.deepEqual(await list[0].list(), []);
});

test("a lost claim does not overwrite another tab's result", async () => {
  const { server, list, now } = tabs(2);
  await list[0].add({ url: "/a", body: {} });
  const release = server.hold();
  const dying = list[0].flush();
  await new Promise((r) => setTimeout(r, 5));
  now.advance(31_000);
  server.script.push({ outcome: "conflict", status: 412, body: { why: "newer" } });
  await list[1].flush(); // tab 2 gets a conflict
  release();
  await dying; // tab 1's success must not delete the conflict
  const [e] = await list[0].list();
  assert.equal(e.state, "conflict");
});

test("webLock runs directly without the API, and returns BUSY when held", async () => {
  assert.equal(await webLock("x", undefined)(async () => 7), 7);
  const locks = fakeLocks();
  const lock = webLock("x", locks);
  let inner;
  const outer = await lock(async () => {
    inner = await lock(async () => "never");
    return "ran";
  });
  assert.equal(outer, "ran");
  assert.equal(inner, BUSY);
});

test("tabChannel posts to other tabs and is silent without BroadcastChannel", async () => {
  const quiet = tabChannel("x", undefined);
  quiet.post({});
  assert.equal(typeof quiet.listen(() => {}), "function");
  quiet.close();

  const a = tabChannel("offline-first-kit-test");
  const b = tabChannel("offline-first-kit-test");
  const got = new Promise((resolve) => b.listen(resolve));
  a.post({ type: "changed" });
  assert.deepEqual(await got, { type: "changed" });
  a.close();
  b.close();
  a.post({ type: "after close" }); // does not throw
});
