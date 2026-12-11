# offline-first-kit

A small, dependency-free JavaScript kit for offline-first web apps: a safe outbox for writes, checked versioned app caches, and clear connection status in Arabic and English.

A shop till, a field form or a clinic register must keep working when the internet drops, and must not lose or double any change when it comes back. This kit gives a web app three parts for that. Each part works alone or with the others:

- **Outbox.** Every write (a sale, a price change) is saved on the device first, then sent. Each write carries an idempotency key, so a retry is never applied twice by a server that honours the key. When the server says "this changed since you read it", the write is kept for the user to decide. Nothing is overwritten silently.
- **Versioned app cache.** A service worker keeps one complete copy of the app's files per version. Every file is checked against its SHA-256 hash before the version is used. A new version starts only when the user accepts it, and then every open tab reloads together.
- **Connection status.** A short, accessible status line in formal Arabic and English: offline, sign in again, server unreachable, sending, waiting, needs your decision, all sent. Arabic plurals are correct, and Arabic text is laid out right to left.

The kit is plain ES modules for the browser. There is no build step and no dependency. Node.js is needed only for the tests and the manifest script.

## Status

Version 0.1.0, released 2026-12-11 (tag `v0.1.0`). Read this before you rely on the kit:

- **Run in headless Chromium in CI:** the CI job named `browser` (on `ubuntu-latest`, headless Chromium through Playwright 1.65.1, running `node scripts/browser-check.mjs`) passes three checks on every push: the page loads from the cache while offline; an offline sale is queued and the cart is cleared only after it is saved; and with "Update now" the new worker waits, the page reloads and the cart is kept.
- **Node.js tests in CI:** on Ubuntu and Windows with Node.js 22 and 24. macOS is not tested.
- **Also tested in Node.js:** the outbox, the status line, the sync logic and the service worker parts, with fake caches and fake workers, plus a run against a real local HTTP server.
- **Not tested yet:** Firefox, Safari, phones, and Background Sync in a real browser. Safari support for module service workers is not confirmed.

## Requirements

- A current browser with ES modules, IndexedDB and `fetch`. See [Browser support](#browser-support) for the details of each feature.
- Node.js 22 or newer to run the tests, the example server and the manifest script.
- A server that you control. It must honour the `Idempotency-Key` header. See [What your server must do](#what-your-server-must-do).

## Installation

The kit is not published on the npm registry. Install it from GitHub:

```bash
npm install github:malik7mb7/offline-first-kit
```

The files are then in `node_modules/offline-first-kit/src/`. Browsers load them as normal files, so serve that folder with your app, or copy it into your static folder:

```bash
cp -r node_modules/offline-first-kit/src public/offline-first-kit
```

You can also copy the `src` folder of this repository by hand. It has no dependencies.

Import the files with relative paths, as the examples below do. A service worker cannot use an import map, so relative paths work in both the page and the worker.

## Quick start

This is the page side, as the example app uses it. It assumes the kit is served at `./offline-first-kit/` and the page has `<div id="status"></div>`.

```js
import {
  createOutbox, openIdbStore, memoryStore, httpSender, webLock, tabChannel,
  startAutoSync, statusBar, askPersistence,
} from "./offline-first-kit/index.js";

// Open the database now, so a failure (private mode, blocked) can fall back to memory.
let store;
try {
  store = await openIdbStore("shop-outbox");
} catch {
  store = memoryStore(); // writes are lost when the page closes; tell the user
}

// One name per app for the database, the lock and the channel.
let sync = null;
const channel = tabChannel("shop-outbox");
const outbox = createOutbox({
  store,
  send: httpSender(),
  lock: webLock("shop-outbox"),
  onChange: () => {
    channel.post({ type: "changed" }); // tell the other tabs
    sync?.refresh().catch(() => {});   // show "sending" in this tab too
  },
});

const bar = statusBar(document.getElementById("status"), { lang: "ar" });
sync = startAutoSync({ outbox, channel, onUpdate: (snapshot) => bar.update(snapshot) });

// Saved on this device first, then sent as soon as possible.
await sync.add({ method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 2 }] } });

// baseVersion is the version of the product you read. It is sent as If-Match.
await sync.add({ method: "PUT", url: "/api/products/p1", body: { price: 1750 }, baseVersion: 1 });

// Ask the browser to keep this site's data under storage pressure.
await askPersistence();
```

`startAutoSync` replays the outbox when the page starts, when the browser reports that it is online again, when the tab becomes visible, when the next retry is due, and when another tab changes the outbox. It also checks every 30 seconds while writes wait.

`onUpdate` calls never overlap. If several snapshots arrive while one call runs, only the newest is delivered next. An error thrown in `onUpdate` is ignored, so a broken view does not stop the syncing. The status shows "sending" only while a write is really being sent, so call `sync.refresh()` from `onChange`, as above, to show it in the tab that sends.

After the user signs in again, call `outbox.resume()` and then `sync.kick()`; see [Paused writes](#paused-writes).

To add the versioned app cache, see [The service worker](#the-service-worker).

## Usage

### The outbox on its own

This script runs in Node.js with the memory store and a fake server. Save it as `try-outbox.mjs` in the root of this repository:

```js
import { createOutbox, memoryStore, classifyStatus, describeStatus } from "./src/index.js";

// A fake server. Product p1 is at version 2: a write based on version 1 is refused.
const serverVersion = 2;
const send = async (entry) => {
  let status = 201;
  if (entry.method === "PUT") status = entry.baseVersion === serverVersion ? 200 : 412;
  return { outcome: classifyStatus(status), status, body: { version: serverVersion } };
};

const outbox = createOutbox({ store: memoryStore(), send });

await outbox.add({ method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 2 }] } });
await outbox.add({ method: "PUT", url: "/api/products/p1", body: { price: 1750 }, baseVersion: 1 });

console.log("first flush:", await outbox.flush());

const [entry] = await outbox.list();
console.log("kept:", entry.state, entry.lastStatus, entry.url);

const view = describeStatus("en", { online: true, ...(await outbox.summary()) });
console.log(view.title, "|", view.lines.join(" "));

// The user chooses "use mine": send again, based on the server's version.
await outbox.resolve(entry.id, { action: "retry", baseVersion: entry.answer.version });
console.log("second flush:", await outbox.flush());
console.log(describeStatus("en", { online: true, ...(await outbox.summary()) }).title);
```

Run it with `node try-outbox.mjs`. The output is:

```text
first flush: { sent: 1, retry: 0, conflict: 1, rejected: 0, paused: 0, lost: 0 }
kept: conflict 412 /api/products/p1
Some changes need your decision | The server did not accept them. Nothing was overwritten. 1 change conflicts with a newer copy on the server.
second flush: { sent: 1, retry: 0, conflict: 0, rejected: 0, paused: 0, lost: 0 }
Online, all changes sent
```

The sale was sent and removed from the outbox. The price change was kept as a conflict, with the server's answer in `entry.answer`. The `412` was a definite refusal, so the write was not applied. After the user's decision, it was therefore sent again with a new idempotency key.

### Outbox API

`createOutbox({ store, send, lock, onChange, ...limits })` returns these functions:

| Function | What it does |
|----------|--------------|
| `add({ method, url, body, group, baseVersion, label })` | Saves a write. `method` is `POST`, `PUT`, `PATCH` or `DELETE`. `body` must be JSON. `group` defaults to the URL. |
| `list()` | All stored entries, oldest first. |
| `flush({ soon })` | Sends what may be sent now. Returns counts, or `{ busy: true }` when another tab is replaying. |
| `resolve(id, { action, body, baseVersion })` | For an entry in conflict, rejected or paused. `action: "discard"` deletes it. `action: "retry"` sends it again, optionally changed. See the key rule below. |
| `resume()` | After the user signed in again: every paused entry waits to be sent again, with the same key. Returns how many. |
| `summary()` | Counts for a status line: `total`, `pending`, `sending`, `conflicts`, `rejected`, `paused`, `nextAt`, `oldest`, `network`. |

`resolve()` refuses an entry that is still waiting to be sent (an `OutboxError` with code `pending`), and an entry that is being sent right now (code `busy`). For a retry, it chooses the idempotency key like this:

- **New key** when the last try ended with a definite answer other than `2xx`, such as `412`. The server did not apply the write under the old key, so the retry is a new request.
- **Same key** when the write may already be applied. The entry then has `maybeApplied: true`: its last try got no answer, got a redirect, or got a `409` that kept saying "still running". A paused entry also keeps its key. The server can then recognise the write if it was applied. A changed `body` is refused in this case (code `mayBeApplied`), because the same key with another body would be a different request. Send it unchanged, or discard it.

The default limits are in `DEFAULTS`:

| Option | Default | Meaning |
|--------|---------|---------|
| `maxEntries` | `500` | `add()` throws an `OutboxError` with code `full` past this count. |
| `maxBodyBytes` | `262144` (256 KiB) | `add()` throws with code `tooLarge` for a larger body. |
| `leaseMs` | `30000` | How long a tab may hold an entry while it sends it. |
| `baseDelayMs` | `2000` | First retry delay. It doubles on each attempt, with random jitter. |
| `maxDelayMs` | `300000` | Longest retry delay (5 minutes). |

Writes in the same `group` are sent one after another. A later write never overtakes an earlier one that is waiting, in conflict or rejected. So a conflict on `/api/products/p1` holds back later writes to that URL until the user resolves it. Writes to other URLs continue.

`idbStore(name)` keeps the outbox in IndexedDB. Every transaction uses `durability: "strict"`, so the browser reports success only after the data is on disk. It opens the database at the first transaction. `openIdbStore(name)` opens it at once and rejects if that fails, so the app can fall back to `memoryStore()` before the first write, as the quick start does. `memoryStore()` keeps the outbox in memory. Use it for tests, and as a fallback where IndexedDB is missing; its data is lost when the page closes.

## The service worker

The worker keeps one cache per version, named with a prefix and the version. At install it downloads every file of the manifest, bypassing the HTTP cache, and checks each file against its SHA-256 hash. It writes a "complete" marker last. The marker holds a SHA-256 digest of the file list (paths and hashes). If any file fails or does not match, the install fails and the browser keeps the old version. The worker answers only from a complete cache of its own version, so a page never gets a mix of old and new files from it.

If a version name is reused for other files, the digest no longer matches, and the version is installed again. A marker without a digest, from an older release of the kit, is not trusted either. If the cache fails while the worker answers a request, the worker uses the network instead of breaking the page.

### 1. Write the worker

Put `sw.js` in the folder of your page. `registerApp()` registers it as a module worker with the scope `./`.

```js
// sw.js
import { serveVersion } from "./offline-first-kit/sw-cache.js";

/* offline-first-kit manifest: start */
/* offline-first-kit manifest: end */

serveVersion(self, { manifest: MANIFEST, prefix: "shop-" });
```

`serveVersion` handles `install`, `activate` (it deletes the caches of other versions with the same prefix), `fetch`, and the `skip-waiting` message that the page sends when the user accepts an update.

The worker answers only `GET` requests of its own origin. A request for a file in the manifest gets that file. A navigation inside the scope gets the `shell` page. Everything else, including your API, goes to the network as usual.

### 2. Describe the files

Create `offline.config.json` next to the worker. Map each URL path to a file, relative to the config:

```json
{
  "worker": "sw.js",
  "version": "auto",
  "shell": "/index.html",
  "networkOnly": ["/api/"],
  "files": {
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/offline-first-kit/index.js": "offline-first-kit/index.js"
  }
}
```

List every file the page needs offline, including every kit file that your page imports. With `"version": "auto"`, the version name is derived from the file hashes.

### 3. Write the manifest into the worker

Run the manifest script after every change to the app's files. It replaces the block between the two marker lines. It also checks the manifest with the same rules as the worker, so a bad path or a missing `shell` file fails here instead of at install:

```bash
npx offline-first-manifest offline.config.json
```

The `--check` option changes nothing. It fails when the manifest in the worker is out of date, which is useful in CI. For the example app in this repository:

```bash
node scripts/build-manifest.mjs example/offline.config.json --check
```

```text
Up to date: version 92ac5dd258c9, 15 files.
```

After a change to `example/styles.css`, the same check fails with exit code 1:

```text
Out of date: example/sw.js. Run: node scripts/build-manifest.mjs example/offline.config.json
```

Running the script without `--check` writes the new manifest:

```text
Version d93950e00b74: 15 files written into example/sw.js
```

When nothing has changed, it writes nothing and says so:

```text
Version 92ac5dd258c9: 15 files; example/sw.js was already up to date.
```

The version names above depend on the file contents, so yours will differ.

### 4. Register the worker from the page

```js
import { registerApp } from "./offline-first-kit/index.js";

const notice = document.getElementById("update");   // your "A new version is ready" notice
const button = document.getElementById("apply");    // your "Update now" button

registerApp("./sw.js", {
  onUpdateReady: (apply) => {
    notice.hidden = false;
    button.onclick = apply;   // switch only when the user clicks
  },
}).catch(() => {
  // No module service worker here: the app works online, but its files are not kept offline.
});
```

`registerApp` resolves to `null` when the browser has no service workers.

### The update flow

1. You deploy new files and run the manifest script. The worker file changes, so the browser installs the new worker when it next checks for an update.
2. The new worker downloads and checks every file. The old worker keeps serving the open pages meanwhile.
3. When the new version is complete and waiting, `onUpdateReady` is called in each open tab. Nothing changes yet.
4. When the user accepts in one tab, `apply()` tells the waiting worker to take over.
5. Every tab that the old worker controlled reloads, so no page keeps running old code next to the new worker.

The first install is not an update. It does not take control of the open page and does not reload it; the worker serves the page from its next load. A page that was opened before any worker existed stays without a worker: it is never offered an update and is not reloaded. It runs from the worker after its next load.

Because every tab reloads, keep unsaved input where a reload does not lose it. The example keeps each tab's cart in `sessionStorage`, and every sale is already in the outbox, so "Update now" loses nothing.

### Background Sync

Where the browser has Background Sync (Chromium only), the worker can also replay the outbox after the page was closed. Give the worker its own outbox on the same database, lock and channel as the page, and pass a `syncTag` to `startAutoSync` in the page:

```js
// sw.js, after serveVersion(...)
import { createOutbox } from "./offline-first-kit/outbox.js";
import { idbStore } from "./offline-first-kit/idb-store.js";
import { httpSender } from "./offline-first-kit/http.js";
import { webLock, tabChannel } from "./offline-first-kit/tabs.js";
import { replayForSync } from "./offline-first-kit/sync.js";

const channel = tabChannel("shop-outbox");
const outbox = createOutbox({
  store: idbStore("shop-outbox"),
  send: httpSender({ base: self.registration.scope }),
  lock: webLock("shop-outbox"),
  onChange: () => channel.post({ type: "changed" }),
});

self.addEventListener("sync", (event) => {
  if (event.tag === "shop-outbox") event.waitUntil(replayForSync(outbox));
});
```

`replayForSync(outbox)` replays once. It throws while writes still wait to be sent, or while another tab holds the lock, so the browser schedules the sync again. Conflicts, rejected writes and paused writes need the user, so they do not cause another try.

## What your server must do

The kit works with any plain HTTP/JSON server, but the safety of the outbox depends on the server. The example server, `example/server.mjs`, is a short reference implementation of these rules.

1. **Honour `Idempotency-Key`.** The outbox sends a new UUID for each write and reuses it for every retry of that write. The header value is a Structured Field string, so it arrives in double quotes, for example `Idempotency-Key: "3b1e…"`. Remember the answer of each completed write by its key. When the same key comes again, return the same answer and do not apply the write again. When the same key comes with a different body, refuse it (the IETF draft uses `422`).
2. **Check `If-Match`.** An entry with a `baseVersion` is sent with `If-Match`. `entityTag(version)` makes the value: an entity tag as your server sent it (`"3"` or `W/"3"`) is kept as given, and a bare token (`3` or `abc-1`) is quoted (`"3"`, `"abc-1"`). A `baseVersion` that is neither, for example one with a space, is rejected without being sent. If the record has changed since that version, answer `412 Precondition Failed` and change nothing. Put the current record in the body, so the user can compare.
3. **Answer `409 Conflict`** when the write cannot apply to the current state, for example a sale of more than the stock. Put the current state in the body.
4. **Send `Retry-After`** with `429` or `503` when the client should wait. The outbox reads seconds or an HTTP date, and caps the wait at one day.
5. **Answer `401` when the session has expired.** Do not redirect API calls to a sign-in page. The outbox never follows a redirect, and pauses the queue on a `401`, a `407` or any redirect; see [Paused writes](#paused-writes).
6. **Use the right error codes.** Use `4xx` codes other than those above only when a retry cannot help. Such writes are kept as rejected and are never retried automatically.

The example server shows these answers. With the server just started, these `curl` commands give the output below each one (only the status line, the relevant header and the body are shown):

```bash
curl -i -X POST http://127.0.0.1:8094/api/sales -H 'content-type: application/json' \
  -H 'Idempotency-Key: "sale-0001"' -d '{"items":[{"id":"p1","qty":2}]}'
```

```text
HTTP/1.1 201 Created
{"id":"S-0001","items":[{"id":"p1","qty":2}],"total":3000}
```

The same command again is a retry. The sale is not recorded twice:

```text
HTTP/1.1 201 Created
idempotency-replayed: true
{"id":"S-0001","items":[{"id":"p1","qty":2}],"total":3000}
```

The same key with a different body (`{"items":[{"id":"p2","qty":1}]}`):

```text
HTTP/1.1 422 Unprocessable Entity
{"error":"This Idempotency-Key was used for a different request"}
```

A price change based on version 1 succeeds once. A second change that is still based on version 1 is refused:

```bash
curl -i -X PUT http://127.0.0.1:8094/api/products/p1 -H 'content-type: application/json' \
  -H 'Idempotency-Key: "price-0002"' -H 'If-Match: "1"' -d '{"price":1800}'
```

```text
HTTP/1.1 412 Precondition Failed
etag: "2"
{"error":"version","product":{"id":"p1","name":{"ar":"قهوة عربية","en":"Arabic coffee"},"price":1750,"stock":18,"version":2}}
```

A sale of more than the stock:

```text
HTTP/1.1 409 Conflict
{"error":"stock","products":[{"id":"p1","name":{"ar":"قهوة عربية","en":"Arabic coffee"},"price":1750,"stock":18,"version":2}]}
```

The IETF draft also uses `409` for "the first request with this key is still running". The outbox handles that case; see [A 409 after a lost answer](#a-409-after-a-lost-answer).

## What each HTTP answer means

`httpSender()` sends each entry with `fetch` and classifies the answer with `classifyStatus()`:

| Answer | Outcome | What the outbox does |
|--------|---------|----------------------|
| `2xx` | `done` | Deletes the entry. |
| `412` | `conflict` | Keeps the entry and the server's answer. Holds back later writes in the same group. Waits for `resolve()`. |
| `409` | `conflict`, or `retry` after a lost answer | Usually the same as `412`. After a try that got no answer, it is retried a few times first; see below. |
| `408`, `425`, `429`, `5xx` | `retry` | Waits for `Retry-After`, or for an exponential backoff with jitter, then tries again with the same key. |
| No answer (offline, DNS failure, connection refused, timeout) | `retry` | Same as above. The current replay stops, because the other writes would fail too. The status shows "Cannot reach the server". |
| `401`, `407`, any `3xx` redirect | `paused` | Stops the queue and keeps every key. Waits for `resume()` after the user signs in again. |
| Any other answer, such as `400`, `403`, `404`, `422`, `428` | `rejected` | Keeps the entry and the answer. Never retries it automatically. Waits for `resolve()`. |

### Paused writes

A session can expire while writes wait. The server then answers `401`, or redirects to a sign-in page. `httpSender` uses `redirect: "manual"`, so a redirect is never followed, and a sign-in page is never taken for a successful write. A redirect can come after the server has applied the write, so the outbox keeps the key.

On a `401`, a `407` or a redirect, the entry becomes `paused` and the current replay stops. The other writes keep waiting. `summary().paused` counts the paused entries, and the status state is `paused` ("Sign in again to send changes"). After the user signs in again, call `outbox.resume()`: every paused entry waits to be sent again, with the same key.

This script shows it with a fake server. Save it as `try-paused.mjs` in the root of this repository:

```js
import { createOutbox, memoryStore, classifyStatus, describeStatus } from "./src/index.js";

// A fake server: the session has expired (401) until the user signs in again.
let signedIn = false;
const keys = [];
const send = async (entry) => {
  keys.push(entry.key);
  const status = signedIn ? 201 : 401;
  return { outcome: classifyStatus(status), status };
};

const outbox = createOutbox({ store: memoryStore(), send });
const sale = await outbox.add({ method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 1 }] } });
await outbox.add({ method: "POST", url: "/api/sales", body: { items: [{ id: "p2", qty: 3 }] } });

console.log("flush:", await outbox.flush());
const summary = await outbox.summary();
console.log("paused:", summary.paused, "pending:", summary.pending);
console.log(describeStatus("en", { online: true, ...summary }).title);

// resolve() refuses a write that is still waiting.
const [, second] = await outbox.list();
await outbox.resolve(second.id, { action: "discard" }).catch((error) => console.log("resolve:", error.code));

signedIn = true;
console.log("resumed:", await outbox.resume());
console.log("flush:", await outbox.flush());
console.log("same key after sign-in:", keys[0] === keys[1] && keys[0] === sale.key);
```

Run it with `node try-paused.mjs`. The output is:

```text
flush: { sent: 0, retry: 0, conflict: 0, rejected: 0, paused: 1, lost: 0 }
paused: 1 pending: 1
Sign in again to send changes
resolve: pending
resumed: 1
flush: { sent: 2, retry: 0, conflict: 0, rejected: 0, paused: 0, lost: 0 }
same key after sign-in: true
```

### A 409 after a lost answer

A request can time out on the device while the server is still working on it. The retry carries the same idempotency key, so a server that follows the IETF draft answers `409` until the first request finishes. That `409` does not mean that the data conflicts.

So the outbox treats a `409` as "still running" when both of these are true:

- it is not the first try of the write, and
- an earlier try with the same key ended without a clear answer (a timeout, a cut connection or a redirect).

Then the entry stays pending with `lastStatus` `409` and `lastError` `"still running"`, and is sent again with the same key after the usual backoff. This happens at most 3 times. After that, or when a first try gets `409`, the `409` is a conflict as described above. A `412` is always a conflict. A conflict that came from a `409` that kept saying "still running" is marked `maybeApplied`, so `resolve()` keeps its key.

This script shows the three tries with a fake clock and a fake server. Save it as `try-409.mjs` in the root of this repository:

```js
import { createOutbox, memoryStore, classifyStatus } from "./src/index.js";

// A fake clock, so the example does not have to wait for the backoff.
let clock = 0;
const now = () => clock;

// Try 1: the answer is lost. Try 2: the server still runs the first request (409). Try 3: done.
const answers = [null, 409, 201];
const send = async () => {
  const status = answers.shift();
  if (status === null) return { outcome: "retry", network: true, error: "timeout" };
  return { outcome: classifyStatus(status), status };
};

const outbox = createOutbox({ store: memoryStore(), send, now });
await outbox.add({ method: "POST", url: "/api/sales", body: { items: [{ id: "p1", qty: 2 }] } });

for (let i = 1; i <= 3; i++) {
  const counts = await outbox.flush({ soon: true });
  const [entry] = await outbox.list();
  console.log(`try ${i}:`, counts, entry ? `${entry.state}, ${entry.lastStatus}, ${entry.lastError}` : "sent");
  clock += 10 * 60_000; // ten minutes later
}
```

Run it with `node try-409.mjs`. The output is:

```text
try 1: { sent: 0, retry: 1, conflict: 0, rejected: 0, paused: 0, lost: 0 } pending, null, timeout
try 2: { sent: 0, retry: 1, conflict: 0, rejected: 0, paused: 0, lost: 0 } pending, 409, still running
try 3: { sent: 1, retry: 0, conflict: 0, rejected: 0, paused: 0, lost: 0 } sent
```

### Timeouts and authorization

A request gives up after 20 seconds by default (`timeoutMs`), which is below the 30-second lease. Use the `headers` option for authorization. It can be a function, which is called for each request, so a token is never stored in the outbox:

```js
const send = httpSender({ headers: () => ({ authorization: `Bearer ${getToken()}` }) });
```

## Status states

`describeStatus(lang, snapshot)` turns the snapshot from `startAutoSync` into a title, extra lines, a state and a tone. `statusBar(element)` shows it in an element with `role="status"`, so screen readers announce changes politely.

The snapshot is `{ online, ...outbox.summary() }`. The first state that matches wins:

| State | When | Tone | English title | Arabic title |
|-------|------|------|---------------|--------------|
| `offline` | The browser reports that it is offline. | `warn` | Offline | غير متصل |
| `paused` | Some writes are paused until the user signs in again. | `error` | Sign in again to send changes | سجّل الدخول مجدداً لإرسال التغييرات |
| `syncing` | A write is being sent right now, by this tab or another (`summary().sending > 0`). | `busy` | Sending changes… | جارٍ إرسال التغييرات… |
| `unreachable` | Writes wait and the last attempt got no answer. | `warn` | Cannot reach the server | تعذّر الوصول إلى الخادم |
| `attention` | Some writes are in conflict or rejected. | `error` | Some changes need your decision | بعض التغييرات تحتاج إلى قرارك |
| `waiting` | Writes wait for their next try. | `busy` | Online, changes waiting | متصل، وهناك تغييرات بانتظار الإرسال |
| `saved` | Nothing waits. | `ok` | Online, all changes sent | متصل، وأُرسلت جميع التغييرات |

The browser's online flag is only a hint, so the kit also uses the result of real requests. A local network without internet access often counts as online; then the status shows "Cannot reach the server" after the first failed write. The kit learns about the server only from writes. With no writes waiting, a server that is down is not detected.

`statusBar` does not render the same text again, so screen readers do not repeat an unchanged status.

The extra lines count the waiting (including paused), conflicting and refused writes. When the oldest write has waited for a day or more, a line warns the user not to clear the browser's data.

## Arabic, RTL and plurals

Counted messages use `Intl.PluralRules`. Arabic has six plural forms, and each has its own text. `t(lang, key, { n })` gives:

```js
import { t } from "./src/index.js";
for (const n of [0, 1, 2, 3, 11, 100]) console.log(n, "|", t("ar", "pending", { n }), "|", t("en", "pending", { n }));
```

```text
0 | لا توجد تغييرات بانتظار الإرسال. | 0 changes are waiting to be sent.
1 | تغيير واحد بانتظار الإرسال. | 1 change is waiting to be sent.
2 | تغييران بانتظار الإرسال. | 2 changes are waiting to be sent.
3 | 3 تغييرات بانتظار الإرسال. | 3 changes are waiting to be sent.
11 | 11 تغييراً بانتظار الإرسال. | 11 changes are waiting to be sent.
100 | 100 تغيير بانتظار الإرسال. | 100 changes are waiting to be sent.
```

Numbers use Western digits (0-9) by default. Pass `numerals: "arab"` for Arabic-Indic digits; `t("ar", "pending", { n: 15, numerals: "arab" })` gives `١٥ تغييراً بانتظار الإرسال.` The same option works for `describeStatus` and `statusBar`.

A full status in Arabic, for three waiting writes, the oldest two days old:

```js
import { describeStatus } from "./src/index.js";
console.log(describeStatus("ar", { online: true, pending: 3, network: false, oldest: 0 }, { now: 2 * 86400000 + 5 }));
```

```text
{
  state: 'waiting',
  tone: 'busy',
  lang: 'ar',
  dir: 'rtl',
  title: 'متصل، وهناك تغييرات بانتظار الإرسال',
  lines: [
    'ستُرسَل تلقائياً.',
    '3 تغييرات بانتظار الإرسال.',
    'ينتظر أقدم تغيير منذ يومين. لا تمسح بيانات هذا المتصفح قبل إرساله.'
  ]
}
```

`statusBar` sets `lang` and `dir` on its element, so Arabic is laid out right to left even inside an English page. `bar.setLang("en")` switches the language. All texts are in `MESSAGES` in `src/i18n.js`, and `t()` accepts your own `messages` object.

## Several tabs

Many users open the same app in two tabs. The kit keeps the outbox correct in that case:

- **Leases.** Before a tab sends an entry, it claims it with a lease inside a store transaction. Two tabs never send the same entry at the same time.
- **A tab that dies.** If a tab closes or crashes while it sends, its lease runs out after `leaseMs`. Another tab then sends the entry again with the same idempotency key, so the server does not apply it twice. If the first request is still running on the server, see [A 409 after a lost answer](#a-409-after-a-lost-answer).
- **Web Locks.** `webLock(name)` lets only one tab replay at a time. The other tabs get `{ busy: true }` from `flush()`. Without the Web Locks API, the lock simply runs, and the leases keep the outbox correct.
- **BroadcastChannel.** `tabChannel(name)` tells the other tabs that the outbox changed, so their status lines update. Without the API, it does nothing.

The tests cover two and five tabs replaying at once, with and without locks, and a tab that dies mid-send. In each case every write is sent exactly once.

## Browser support

| Feature | Support | Effect on the kit |
|---------|---------|-------------------|
| IndexedDB, Cache API, Web Locks | Widely available. The Cache API is [Baseline since 2018](https://developer.mozilla.org/en-US/docs/Web/API/Cache), and the [Web Locks API since March 2022](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API). | Used as described. |
| Module service workers | Chrome and Edge 91 and newer ([web.dev](https://web.dev/articles/es-modules-in-sw)). Firefox [announced](https://groups.google.com/a/mozilla.org/g/dev-platform/c/ns3a6N_PVYs) them for Firefox 147. Safari support is not confirmed from an official source. | Where the registration fails, the outbox and the status still work, but the app's files are not kept for offline use. |
| Background Sync | Chromium browsers only: Chrome, Edge, Opera and Samsung Internet. Not in Firefox or Safari ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API), [caniuse](https://caniuse.com/background-sync)). | Only an extra trigger. The page replays the outbox by itself whenever it is open, in every browser. |
| `navigator.onLine` | Everywhere, but [unreliable](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine). | Used as a hint only. |

Service workers, the Cache API and Background Sync need a secure context: HTTPS, or `localhost` during development.

### Storage can be cleared

Browser storage is not a backup. By default, a site's data is "best effort", and the browser may delete it under storage pressure, all of the site's data at once. `askPersistence()` asks the browser to keep it. Firefox asks the user; Chrome and Safari decide by themselves from how the site is used.

Safari, with tracking prevention on, deletes the data that scripts created for a site that had no user interaction in the last 7 days of browser use. Writes that wait longer than that on Safari can be lost. See [MDN: Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

For this reason the status line counts the waiting writes and warns when the oldest one is a day old or more.

## Limits

- The outbox is a waiting room, not a database. It sends writes; it does not download or merge data sets.
- Queued data is stored as plain JSON in IndexedDB. It is not encrypted.
- Conflicts are not merged automatically. The user decides with `resolve()`.
- The service worker serves only the files in the manifest, and only from a complete cache of its own version.
- The service worker parts run in headless Chromium in CI only; Firefox, Safari and phones are not tested yet. See [Status](#status).

### Not in v0.1

- Sync of whole data sets (downloads, deltas, CRDTs).
- File uploads in the outbox.
- Encryption of queued data.
- Server libraries. The example server is a reference only.
- Push messages.
- A plugin for a build tool.
- Wrappers for React, Vue or other frameworks.

## Run the example

The example is a small point-of-sale app for a shop. Its products and prices are made up, in Jordanian dinars. It uses every part of the kit: the outbox for sales and price changes, the status line, and the versioned app cache. Its page is in Arabic, with a button to switch to English.

```bash
git clone https://github.com/malik7mb7/offline-first-kit.git
cd offline-first-kit
npm start
```

Open `http://offline-first-kit.localhost:8094/` in your browser. The server keeps its data in memory, so a restart starts from the sample products again.

To use another port, set the `PORT` variable (in PowerShell: `$env:PORT=8095; npm start`):

```bash
PORT=8095 npm start
```

```text
Open http://offline-first-kit.localhost:8095/
(If your browser cannot open that name, use http://127.0.0.1:8095/ - it keeps separate data.)
```

Under **Test tools**, the page can make the server stop answering, or lose the answer to the next write after the server has done it. The second tool shows that the retry is not applied twice. For a real outage, stop the server or disconnect the network.

How the example uses the kit:

- **Sales.** Each sale is its own group (`sale:<id>`), so one refused sale does not hold back the others. A sale is saved in the outbox before the cart is cleared. If saving fails, the cart stays as it was and the page shows why: the queue is full, the device storage is full, or the save failed.
- **Price changes.** Two price changes to one product made offline follow each other. The second is based on the version that the first will produce, so it does not conflict with the first.
- **Cart.** Each tab keeps its cart in `sessionStorage`, so "Update now", which reloads every tab, loses nothing.
- **Code.** `example/pos.js` holds the rules that do not touch the page, so the Node tests can check them. `example/app.js` is the page, and `example/sw.js` is the worker.

## Run the tests

```bash
npm test
```

The tests use only Node.js and need no network access. They cover the outbox (order, retries, backoff, leases, several tabs, conflicts, limits), the HTTP classification and headers, the status texts and Arabic plurals, the service worker cache with fakes, the manifest script, the example server, the example's rules in `pos.js`, and an end-to-end run of the outbox against the example server. The summary ends with:

```text
ℹ tests 151
ℹ suites 0
ℹ pass 151
ℹ fail 0
```

### Browser check

`scripts/browser-check.mjs` runs the example in headless Chromium. It checks the service worker, the offline load, the outbox replay after the connection returns, and "Update now". It is not part of `npm test`, because it needs a browser. It copies the example to a temporary folder and serves it on `127.0.0.1` with a random free port. To run it:

```bash
npm install --no-save --no-package-lock playwright@1.65.1
npx playwright install chromium
node scripts/browser-check.mjs
```

The CI job `browser` runs the same steps on every push; see [Status](#status).

Check this README and the example's manifest too:

```bash
npm run readme:check
node scripts/build-manifest.mjs example/offline.config.json --check
```

## FAQ

### Why not Workbox?

Workbox is a good, broad toolkit for service workers. Its background-sync module retries a request only when `fetch` throws. As its [documentation](https://developer.chrome.com/docs/workbox/modules/workbox-background-sync) says, requests are not retried when the server answers with a `4xx` or `5xx` status. Its documentation does not mention idempotency keys or conflicts. This kit replays from the page in every browser, adds an idempotency key to every write, retries `5xx` and `429` answers, and keeps conflicts (`409` and `412`) for the user. It is also a few readable files with no build step.

### Can I use the outbox without the service worker?

Yes. The outbox, the HTTP sender, the status line and the tab helpers do not need a service worker. Without one, the page itself must be loaded from the network, and writes are sent whenever the page is open.

### Does it work with my server framework?

Yes, if the server follows the rules in [What your server must do](#what-your-server-must-do). The kit sends plain JSON over HTTP. You can also write your own `send(entry)` function for another transport; it must return an object with an `outcome` of `done`, `retry`, `conflict`, `rejected` or `paused`. If it returns nothing (for example a missing `return`), the write is retried like a failed try, with the error "send returned no result".

### Why does an update wait for the user?

A page that runs old code next to a new worker can break. A reload in the middle of a sale also disturbs the user. So the kit switches only when the user accepts, and then reloads every tab together, including tabs where someone is working. Keep unsaved input where a reload does not lose it, as the example does with its cart in `sessionStorage`.

### What happens if the user clears the browser's data?

Every write that was not sent yet is lost. The status line shows how many writes wait, and warns when the oldest is a day old or more.

## Security

- The example server listens on `127.0.0.1` only. It accepts only the host names `offline-first-kit.localhost` and `127.0.0.1` on its own port, and answers `421` to any other `Host` header. This blocks DNS rebinding attacks from websites.
- The example sends a strict Content Security Policy, as a header and in a `<meta>` tag: scripts and styles only from the same origin, no inline scripts, no frames. It also sends `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.
- The example page sets all text with `textContent`, never as HTML. It loads its files with absolute paths.
- The test switches of the example server (`/api/_demo`) accept only `application/json` and answer `415` to anything else, so a plain HTML form on another site cannot use them.
- The worker downloads app files with `redirect: "error"`, checks each SHA-256 hash, and never caches API answers or other origins.
- `httpSender` never follows a redirect (`redirect: "manual"`), so a sign-in page is never taken for a successful write.
- The outbox stores the queued writes in plain text on the device. Do not queue secrets; pass tokens through the `headers` option of `httpSender` instead.
- The example server is for this computer only. It is not a production server.

To report a vulnerability, follow [SECURITY.md](SECURITY.md).

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).

Made by [malik7mb7](https://malik7mb7.com/en/).
