# Changelog

All notable changes to offline-first-kit are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-11

### Added

- Outbox (`createOutbox`): writes saved first and sent in order per resource, with an idempotency key per write, backoff with jitter and `Retry-After`, leases so several tabs never send the same write at once, and conflicts (409/412) and refusals kept for the user instead of being retried or overwritten.
- Stores: IndexedDB (`idbStore`, durability "strict") and in memory (`memoryStore`).
- `httpSender`: `fetch` with `Idempotency-Key` and `If-Match`, and a clear outcome for every answer.
- `startAutoSync`: replay at start, when online again, when the tab is visible, on a timer and on messages from other tabs; Background Sync where the browser has it.
- Connection status in formal Arabic and English with correct Arabic plurals, and an accessible `statusBar`.
- Versioned app cache for a module service worker (`sw-cache.js`): every file checked against its SHA-256 hash, a complete marker, updates only when the user accepts, and a reload of every tab (`registerApp`).
- `build-manifest` script to write the version manifest into a service worker, with `--check`.
- Example: a small point-of-sale app with a local server and a fake API.
- Paused writes: 401, 407 and redirects (usually to a sign-in page) pause the queue with the same keys until `resume()`. Redirects are never followed (`redirect: "manual"`).
- `maybeApplied` on entries: after a try without a clear answer, `resolve()` keeps the key and refuses a changed body, so a write is never applied twice. `resolve()` refuses entries that are still waiting.
- `replayForSync()` for a Background Sync event: fails while writes still wait, so the browser tries again.
- `openIdbStore()` opens the database first, so an app can fall back to memory.
- `entityTag()`: `If-Match` keeps strong and weak entity tags as given.
- The complete marker of a cached version stores a digest of the file list; a reused version name is installed again.
- The status shows "syncing" only while a write is really being sent, and `statusBar` skips unchanged text.
- A browser check (`scripts/browser-check.mjs`) and a CI job that runs it in headless Chromium.
- A custom `send()` that returns nothing, or something other than an object, is retried like one that throws ("send returned no result"), and its lease is given back.
- Example: the "new version is ready" notice is a live region (`role="status"`), and the storage note follows the language button.
