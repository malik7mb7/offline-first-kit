// The example's service worker (a module worker).
// - Keeps one checked copy of the app's files per version (src/sw-cache.js).
// - Where the browser has Background Sync (Chrome, Edge), also replays the outbox after
//   the page was closed. Other browsers replay from the page when it is open again.

import { serveVersion } from "./src/sw-cache.js";
import { createOutbox } from "./src/outbox.js";
import { idbStore } from "./src/idb-store.js";
import { httpSender } from "./src/http.js";
import { webLock, tabChannel } from "./src/tabs.js";
import { replayForSync } from "./src/sync.js";

/* offline-first-kit manifest: start */
const MANIFEST = {
  "version": "1ec7af50a6c3",
  "files": {
    "/app.js": "0be9e5b86a94ef9ed4c3a07586f72ccece4a19a9b9a4739e8f12b4d0b422a956",
    "/index.html": "871a5363f5ebc2863cc9a275c13d00565c771e4c8f8746eb4994ded014ae679f",
    "/pos.js": "99cb37a28783f0e58be50596484ab50693846affe7e71bf8019bd40928580b1e",
    "/src/http.js": "3cd4034eeabe293e31471a0f31e88efc683c5392ac09581ec5ac976dc5b44d2f",
    "/src/i18n.js": "d8d424f7c12cd8e855d3ba13991212167950d7a6adc3393b56d106d4c2165aac",
    "/src/idb-store.js": "0075992986dc56696b1d0079385f41e0a848541c079f8b3aef889a6c56f7af41",
    "/src/index.js": "8d575cba75cf6edb8abaaefd68e9caf6a3e9390bf0e8953467b3b199c1b3561b",
    "/src/memory-store.js": "a6ade4173feed2864a1aa22158278623a6d544e8a29ed6c323910ef755a2649f",
    "/src/outbox.js": "dd3085ff30fed23817f2eb4f55c4489b5bf1a498a3cd15b77bd0ab988886a424",
    "/src/status-bar.js": "e740403bf15232c45b2b0cc7d228f220108904845ff0209fcb21181a46110e24",
    "/src/status.js": "e7fcb01c30a7d3ae4a93f575eab8445d974aa016269abaf03671d75dfb203173",
    "/src/sw-client.js": "1ff78eecd3b3fb7803654535a761945fb64f2d3ca9b80d676be4d23bc677a493",
    "/src/sync.js": "edde77f344f3988cdbf0ebc30b8b895c9a4707d44d0d0aad35a075b9c11abb2c",
    "/src/tabs.js": "da80aef29675627ab642c5e2e9410049c8faf5cc6a7afc3fc102f983f5e93245",
    "/styles.css": "93c66c6a86fb93576a98d19c8864b2a16009f0228f9a4f22c9e22f6cc423c502"
  },
  "shell": "/index.html",
  "networkOnly": [
    "/api/"
  ]
};
/* offline-first-kit manifest: end */

serveVersion(self, { manifest: MANIFEST, prefix: "pos-" });

const channel = tabChannel("pos-outbox");
const outbox = createOutbox({
  store: idbStore("pos-outbox"),
  send: httpSender({ base: self.registration.scope }),
  lock: webLock("pos-outbox"),
  onChange: () => channel.post({ type: "changed" }),
});

// Background Sync (Chromium only): replays like a tab would, and fails while writes still
// wait, so the browser tries again later. Redirects and 401 pause writes here too.
self.addEventListener("sync", (event) => {
  if (event.tag === "pos-outbox") event.waitUntil(replayForSync(outbox));
});
