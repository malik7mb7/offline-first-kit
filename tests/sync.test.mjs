import { test } from "node:test";
import assert from "node:assert/strict";
import { startAutoSync, replayForSync } from "../src/sync.js";
import { createOutbox } from "../src/outbox.js";
import { memoryStore } from "../src/memory-store.js";
import { fakeClock, fakeServer, counter, until } from "./helpers.mjs";

function setup() {
  const now = fakeClock();
  const server = fakeServer();
  let sync = null;
  // As in the example: the outbox's onChange also refreshes this tab's status.
  const outbox = createOutbox({ store: memoryStore(), send: server.send, now, uuid: counter(), random: () => 0, onChange: () => sync?.refresh() });
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const nav = { onLine: true, serviceWorker: { ready: Promise.resolve({ sync: { register: async (tag) => tags.push(tag) } }) } };
  const tags = [];
  const timers = [];
  const setTimer = (fn, ms) => timers.push({ fn, ms }) - 1;
  const clearTimer = (id) => (timers[id] = null);
  const updates = [];
  const listeners = [];
  const channel = { post() {}, listen: (fn) => (listeners.push(fn), () => listeners.splice(listeners.indexOf(fn), 1)) };
  const start = (extra = {}) =>
    (sync = startAutoSync({ outbox, win, doc, nav, setTimer, clearTimer, now, channel, onUpdate: (s) => updates.push(s), ...extra }));
  return { now, server, outbox, win, doc, nav, timers, updates, start, tags, listeners };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("replays at start and reports a snapshot", async () => {
  const { outbox, server, start, updates } = setup();
  await outbox.add({ url: "/a", body: {} });
  const sync = start();
  await until(() => server.applied.length === 1);
  await settle();
  const last = updates.at(-1);
  assert.equal(last.online, true);
  assert.equal(last.sending, 0);
  assert.equal(last.pending, 0);
  assert.ok(updates.some((u) => u.sending === 1), "said it was sending while the write was claimed");
  sync.stop();
});

test("the online event and a visible tab trigger a replay", async () => {
  const { outbox, server, start, win, doc, nav, now } = setup();
  nav.onLine = false;
  server.script.push("network");
  await outbox.add({ url: "/a", body: {} });
  const sync = start();
  await settle();
  assert.equal(server.applied.length, 0);
  nav.onLine = true;
  now.advance(60_000);
  win.dispatchEvent(new Event("online"));
  await until(() => server.applied.length === 1);
  await outbox.add({ url: "/b", body: {} });
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.equal(server.applied.length, 1, "a hidden tab does not replay");
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await until(() => server.applied.length === 2);
  sync.stop();
});

test("the offline event updates the status", async () => {
  const { start, win, nav, updates } = setup();
  const sync = start();
  await settle();
  nav.onLine = false;
  win.dispatchEvent(new Event("offline"));
  await until(() => updates.at(-1)?.online === false);
  sync.stop();
});

test("plans the next try when a retry is due, and polls while writes wait", async () => {
  const { outbox, server, start, timers, now } = setup();
  await outbox.add({ url: "/a", body: {} });
  server.script.push({ outcome: "retry", status: 503, retryAfterMs: 5000 });
  const sync = start();
  await until(() => timers.some(Boolean));
  const timer = timers.filter(Boolean).at(-1);
  assert.equal(timer.ms, 5000);
  now.advance(5000);
  await timer.fn();
  assert.equal(server.applied.length, 1);
  assert.equal(timers.filter(Boolean).length, 0, "nothing left: no timer");
  sync.stop();
});

test("a write whose lease belongs to another tab is polled for", async () => {
  const { outbox, server, start, timers } = setup();
  await outbox.add({ url: "/a", body: {} });
  server.script.push({ outcome: "conflict", status: 409 });
  await outbox.add({ url: "/b", body: {} });
  server.script.push("network");
  const sync = start();
  await until(() => timers.some(Boolean));
  assert.ok(timers.filter(Boolean).at(-1).ms <= 30_000);
  sync.stop();
});

test("add() queues, asks for Background Sync and sends at once", async () => {
  const { server, start, tags } = setup();
  const sync = start({ syncTag: "pos-outbox" });
  await settle();
  const entry = await sync.add({ url: "/api/sales", body: { n: 1 } });
  assert.equal(entry.state, "pending");
  await until(() => server.applied.length === 1);
  await until(() => tags.length === 1);
  assert.deepEqual(tags, ["pos-outbox"]);
  sync.stop();
});

test("a message from another tab refreshes the status; stop() removes every listener", async () => {
  const { outbox, start, updates, listeners, win } = setup();
  const sync = start();
  await settle();
  const before = updates.length;
  await outbox.add({ url: "/x", body: {} });
  listeners[0]({ type: "changed" });
  await until(() => updates.length > before && updates.at(-1).total === 1);
  sync.stop();
  assert.equal(listeners.length, 0);
  const count = updates.length;
  win.dispatchEvent(new Event("online"));
  await settle();
  assert.equal(updates.length, count);
  assert.equal(await sync.kick(), null);
});

test("a failing flush does not stop the loop", async () => {
  const { start, outbox, updates } = setup();
  outbox.flush = async () => {
    throw new Error("store broken");
  };
  const sync = start();
  await until(() => updates.length >= 1);
  assert.deepEqual(Object.keys(await sync.kick()), ["error"]);
  sync.stop();
});

test("kick() after the server came back sends at once; the timer does not hurry", async () => {
  const { outbox, server, start, timers } = setup();
  await outbox.add({ url: "/a", body: {} });
  server.script.push("network", "network");
  const sync = start();
  await until(() => timers.some(Boolean));
  await timers.filter(Boolean).at(-1).fn(); // the timer fires early (clock not moved): nothing is sent
  assert.equal(server.calls.length, 1);
  await sync.kick(); // e.g. the user pressed a button: the network-only wait is skipped
  assert.equal(server.calls.length, 2);
  await sync.kick();
  assert.equal(server.applied.length, 1);
  sync.stop();
});

test("onUpdate calls never overlap, only the newest waiting snapshot is delivered, and a throwing view is survived", async () => {
  const { start, outbox } = setup();
  let running = 0;
  let overlap = false;
  const seen = [];
  let release;
  const first = new Promise((r) => (release = r));
  const sync = start({
    onUpdate: async (s) => {
      running += 1;
      if (running > 1) overlap = true;
      seen.push(s.total);
      if (seen.length === 1) await first;
      running -= 1;
      if (seen.length === 2) throw new Error("view broke");
    },
  });
  await until(() => seen.length === 1);
  await outbox.add({ url: "/x", body: {}, group: "x" });
  await sync.refresh();
  await sync.refresh();
  release();
  await until(() => seen.length >= 2);
  await settle();
  assert.equal(overlap, false);
  assert.ok(seen.length <= 3, "waiting snapshots were merged");
  await sync.refresh(); // still works after the view threw
  await until(() => seen.length >= 3);
  sync.stop();
});

test("replayForSync: throws while writes still wait, so the browser tries the sync again", async () => {
  const { outbox, server } = setup();
  await outbox.add({ url: "/a", body: {} });
  server.script.push("network");
  await assert.rejects(replayForSync(outbox), /1 writes are still waiting/);
  const result = await replayForSync(outbox); // soon: the network wait is skipped
  assert.equal(result.sent, 1);
  // A conflict needs the user, not another sync: no throw.
  await outbox.add({ url: "/b", body: {} });
  server.script.push({ outcome: "conflict", status: 409 });
  assert.equal((await replayForSync(outbox)).conflict, 1);
});

test("replayForSync throws when another tab holds the lock", async () => {
  const { BUSY } = await import("../src/tabs.js");
  const outbox = createOutbox({ store: memoryStore(), send: fakeServer().send, lock: async () => BUSY });
  await outbox.add({ url: "/a", body: {} });
  await assert.rejects(replayForSync(outbox));
});
