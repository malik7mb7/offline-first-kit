import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { validateManifest, installVersion, activateVersion, cachedResponse, appFileFor, isComplete, sha256Hex, serveVersion, cacheName } from "../src/sw-cache.js";

const SCOPE = "http://127.0.0.1:8094/";
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** CacheStorage in memory. Can be told to fail a put. */
function fakeCaches() {
  const all = new Map();
  let failPut = null;
  const open = async (name) => {
    if (!all.has(name)) all.set(name, new Map());
    const entries = all.get(name);
    return {
      async put(request, response) {
        const url = typeof request === "string" ? request : request.url;
        if (failPut && url.endsWith(failPut)) throw new DOMException("quota", "QuotaExceededError");
        entries.set(url, response);
      },
      async match(request) {
        const url = typeof request === "string" ? request : request.url;
        return entries.get(url)?.clone();
      },
    };
  };
  return {
    all,
    failOn: (suffix) => (failPut = suffix),
    open,
    has: async (name) => all.has(name),
    delete: async (name) => all.delete(name),
    keys: async () => [...all.keys()],
  };
}

/** A fake web server holding files of possibly mixed versions. */
function site(files) {
  const requests = [];
  const fetch = async (request) => {
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (!(path in files)) return new Response("missing", { status: 404 });
    if (files[path] instanceof Error) throw files[path];
    return new Response(files[path], { status: 200 });
  };
  return { fetch, requests, files };
}

const v1files = { "/index.html": "<h1>v1</h1>", "/app.js": "console.log(1)" };
const v2files = { "/index.html": "<h1>v2</h1>", "/app.js": "console.log(2)" };
const manifestFor = (version, files) => ({
  version,
  files: Object.fromEntries(Object.entries(files).map(([p, body]) => [p, sha(body)])),
  shell: "/index.html",
  networkOnly: ["/api/"],
});
const v1 = manifestFor("v1", v1files);
const v2 = manifestFor("v2", v2files);
const opts = (manifest, caches, server) => ({ manifest, caches, fetch: server?.fetch, prefix: "app-", scope: SCOPE });

test("validates manifests", () => {
  assert.equal(validateManifest(v1), v1);
  const bad = [
    null,
    { files: v1.files },
    { version: "a b", files: v1.files },
    { version: "v", files: {} },
    { version: "v", files: { "app.js": sha("x") } },
    { version: "v", files: { "/../x": sha("x") } },
    { version: "v", files: { "/a?b": sha("x") } },
    { version: "v", files: { "/a": "abc" } },
    { version: "v", files: v1.files, shell: "/missing.html" },
    { version: "v", files: v1.files, networkOnly: ["api"] },
  ];
  for (const m of bad) assert.throws(() => validateManifest(m), TypeError, JSON.stringify(m));
});

test("sha256Hex matches Node's hash", async () => {
  assert.equal(await sha256Hex(new TextEncoder().encode("abc")), sha("abc"));
});

test("install downloads every file fresh, checks it, and marks the version complete", async () => {
  const caches = fakeCaches();
  const server = site(v1files);
  assert.equal(await installVersion(opts(v1, caches, server)), "app-v1");
  assert.equal(server.requests.length, 2);
  for (const r of server.requests) {
    assert.equal(r.cache, "reload", "bypasses the HTTP cache");
    assert.equal(r.redirect, "error");
  }
  assert.ok(await isComplete(opts(v1, caches)));
  // Installing again does not download again.
  await installVersion(opts(v1, caches, server));
  assert.equal(server.requests.length, 2);
});

test("a file from another deploy (hash mismatch) fails install and leaves no cache", async () => {
  const caches = fakeCaches();
  const mixed = site({ "/index.html": v2files["/index.html"], "/app.js": v1files["/app.js"] });
  await assert.rejects(installVersion(opts(v2, caches, mixed)), /app\.js: the file on the server is not the one of version v2/);
  assert.equal(caches.all.size, 0);
});

test("a missing file or a network error fails install", async () => {
  const caches = fakeCaches();
  await assert.rejects(installVersion(opts(v1, caches, site({ "/index.html": v1files["/index.html"] }))), /app\.js: HTTP 404/);
  await assert.rejects(installVersion(opts(v1, caches, site({ ...v1files, "/app.js": new TypeError("offline") }))), /offline/);
  assert.equal(caches.all.size, 0);
});

test("a full disk during install deletes the partial cache", async () => {
  const caches = fakeCaches();
  caches.failOn("/complete");
  await assert.rejects(installVersion(opts(v1, caches, site(v1files))), /quota/);
  assert.equal(caches.all.size, 0);
});

test("a partial cache from an interrupted install is replaced, never used", async () => {
  const caches = fakeCaches();
  const partial = await caches.open("app-v1");
  await partial.put(`${SCOPE}index.html`, new Response("half"));
  assert.equal(await isComplete(opts(v1, caches)), false);
  const nav = new Request(`${SCOPE}`, { headers: { accept: "text/html" } });
  Object.defineProperty(nav, "mode", { value: "navigate" });
  assert.equal(await cachedResponse(nav, opts(v1, caches)), null, "goes to the network instead");
  await installVersion(opts(v1, caches, site(v1files)));
  assert.equal(await (await cachedResponse(nav, opts(v1, caches))).text(), "<h1>v1</h1>");
});

test("each worker answers only from its own version", async () => {
  const caches = fakeCaches();
  await installVersion(opts(v1, caches, site(v1files)));
  await installVersion(opts(v2, caches, site(v2files)));
  const get = (path) => new Request(`${SCOPE}${path.slice(1)}`);
  assert.equal(await (await cachedResponse(get("/app.js"), opts(v1, caches))).text(), "console.log(1)");
  assert.equal(await (await cachedResponse(get("/app.js"), opts(v2, caches))).text(), "console.log(2)");
});

test("activate deletes other versions of the same prefix only", async () => {
  const caches = fakeCaches();
  await installVersion(opts(v1, caches, site(v1files)));
  await installVersion(opts(v2, caches, site(v2files)));
  await caches.open("other-app-cache");
  assert.deepEqual(await activateVersion(opts(v2, caches)), ["app-v1"]);
  assert.deepEqual(await caches.keys(), ["app-v2", "other-app-cache"]);
});

test("which requests the worker answers", () => {
  const o = { manifest: v1, scope: SCOPE };
  const req = (url, init = {}, mode) => {
    const r = new Request(url, init);
    if (mode) Object.defineProperty(r, "mode", { value: mode });
    return r;
  };
  assert.equal(appFileFor(req(`${SCOPE}app.js`), o), "/app.js");
  assert.equal(appFileFor(req(`${SCOPE}app.js?v=2`), o), "/app.js");
  assert.equal(appFileFor(req(`${SCOPE}`, {}, "navigate"), o), "/index.html");
  assert.equal(appFileFor(req(`${SCOPE}sales/today`, {}, "navigate"), o), "/index.html");
  assert.equal(appFileFor(req(`${SCOPE}api/products`, {}, "navigate"), o), null, "networkOnly");
  assert.equal(appFileFor(req(`${SCOPE}api/products`), o), null);
  assert.equal(appFileFor(req(`${SCOPE}other.js`), o), null);
  assert.equal(appFileFor(req(`${SCOPE}app.js`, { method: "POST", body: "x" }), o), null);
  assert.equal(appFileFor(req("https://example.com/app.js"), o), null);
  assert.equal(appFileFor(req("http://127.0.0.1:8094/app.js"), { manifest: v1, scope: "http://127.0.0.1:8094/pos/" }), null, "outside the scope");
  assert.equal(appFileFor(req("http://127.0.0.1:8094/pos/app.js"), { manifest: v1, scope: "http://127.0.0.1:8094/pos/" }), "/app.js");
});

test("serveVersion wires install, activate, fetch and the skip-waiting message", async () => {
  const caches = fakeCaches();
  const server = site(v1files);
  const handlers = {};
  let skipped = 0;
  const sw = {
    caches,
    registration: { scope: SCOPE },
    fetch: async (r) => (r.url.includes("/api/") ? new Response("api") : server.fetch(r)),
    skipWaiting: () => skipped++,
    addEventListener: (type, fn) => (handlers[type] = fn),
  };
  serveVersion(sw, { manifest: v1, prefix: "app-" });
  const wait = [];
  handlers.install({ waitUntil: (p) => wait.push(p) });
  await Promise.all(wait);
  assert.equal(cacheName("app-", "v1") in Object.fromEntries(caches.all), true);
  handlers.activate({ waitUntil: (p) => wait.push(p) });
  await Promise.all(wait);

  let answered = null;
  handlers.fetch({ request: new Request(`${SCOPE}app.js`), respondWith: (p) => (answered = p) });
  assert.equal(await (await answered).text(), "console.log(1)");
  answered = null;
  handlers.fetch({ request: new Request(`${SCOPE}api/products`), respondWith: (p) => (answered = p) });
  assert.equal(answered, null, "API calls are left to the browser");

  handlers.message({ data: { type: "skip-waiting" } });
  assert.equal(skipped, 1);
  let reply = null;
  handlers.message({ data: { type: "version" }, source: { postMessage: (m) => (reply = m) } });
  assert.deepEqual(reply, { type: "version", version: "v1" });
  handlers.message({ data: null });
  assert.equal(skipped, 1);
});

test("without a complete cache, app files come from the network", async () => {
  const caches = fakeCaches();
  const handlers = {};
  const sw = { caches, registration: { scope: SCOPE }, fetch: async () => new Response("from network"), skipWaiting() {}, addEventListener: (t, fn) => (handlers[t] = fn) };
  serveVersion(sw, { manifest: v1 });
  let answered;
  handlers.fetch({ request: new Request(`${SCOPE}app.js`), respondWith: (p) => (answered = p) });
  assert.equal(await (await answered).text(), "from network");
});

test("a version name reused for other files is not taken for the old complete copy", async () => {
  const caches = fakeCaches();
  await installVersion(opts(v1, caches, site(v1files)));
  const reused = manifestFor("v1", v2files); // same name, new files: a forgotten version bump
  assert.equal(await isComplete(opts(reused, caches)), false);
  const server = site(v2files);
  await installVersion(opts(reused, caches, server));
  assert.equal(server.requests.length, 2, "downloaded again");
  const hit = await cachedResponse(new Request(`${SCOPE}app.js`), opts(reused, caches));
  assert.equal(await hit.text(), "console.log(2)");
  assert.equal(await isComplete(opts(v1, caches)), false, "the old file list no longer matches");
});

test("an old marker without a file digest is not trusted", async () => {
  const caches = fakeCaches();
  const cache = await caches.open("app-v1");
  await cache.put(`${SCOPE}__offline-first-kit__/complete`, new Response('{"version":"v1"}'));
  assert.equal(await isComplete(opts(v1, caches)), false);
});

test("a broken cache does not break the page: the worker falls back to the network", async () => {
  const handlers = {};
  const caches = { has: async () => { throw new Error("storage broken"); }, open: async () => { throw new Error("storage broken"); } };
  const sw = { caches, registration: { scope: SCOPE }, fetch: async () => new Response("from network"), skipWaiting() {}, addEventListener: (t, fn) => (handlers[t] = fn) };
  serveVersion(sw, { manifest: v1 });
  let answered;
  handlers.fetch({ request: new Request(`${SCOPE}app.js`), respondWith: (p) => (answered = p) });
  assert.equal(await (await answered).text(), "from network");
});
