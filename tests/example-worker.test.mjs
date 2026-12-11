// Loads the example's real service worker file with a fake worker scope.
// (Browsers run it for real; this checks its imports and wiring.) The server maps the URL
// /src/ to the kit's src folder; here the imports are pointed at that folder directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("the example worker loads and listens to install, activate, fetch, message and sync", async () => {
  const types = [];
  const handlers = {};
  const fakeSelf = {
    registration: { scope: "http://127.0.0.1:8094/" },
    caches: {},
    fetch: async () => new Response(""),
    skipWaiting() {},
    addEventListener: (type, fn) => (types.push(type), (handlers[type] = fn)),
  };
  const saved = { self: globalThis.self, indexedDB: globalThis.indexedDB, BroadcastChannel: globalThis.BroadcastChannel };
  globalThis.self = fakeSelf;
  globalThis.BroadcastChannel = undefined; // a real channel would keep the test process alive
  globalThis.indexedDB = {}; // opened only when a sync event comes
  const dir = await mkdtemp(join(tmpdir(), "ofk-sw-"));
  try {
    const src = pathToFileURL(join(process.cwd(), "src")).href;
    const code = (await readFile("example/sw.js", "utf8")).replaceAll('from "./src/', `from "${src}/`);
    await writeFile(join(dir, "sw.mjs"), code);
    await import(pathToFileURL(join(dir, "sw.mjs")).href);
  } finally {
    globalThis.self = saved.self;
    globalThis.indexedDB = saved.indexedDB;
    globalThis.BroadcastChannel = saved.BroadcastChannel;
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(types.sort(), ["activate", "fetch", "install", "message", "sync"]);

  // Background Sync: another tag is ignored; the outbox tag replays with replayForSync, and a
  // failure (here: no usable IndexedDB) rejects, so the browser schedules the sync again.
  const waits = [];
  handlers.sync({ tag: "other", waitUntil: (p) => waits.push(p) });
  assert.equal(waits.length, 0);
  handlers.sync({ tag: "pos-outbox", waitUntil: (p) => waits.push(p) });
  assert.equal(waits.length, 1);
  await assert.rejects(waits[0]);
  assert.match(await readFile("example/sw.js", "utf8"), /waitUntil\(replayForSync\(outbox\)\)/);
});
