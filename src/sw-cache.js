// Versioned app files for a service worker. Import it in a module service worker.
//
// One cache per version, named `${prefix}${version}`. Install downloads every file of
// the manifest, bypassing the HTTP cache, checks each against its SHA-256 hash, stores
// them, and writes a "complete" marker last. If anything fails, the partial cache is
// deleted and install fails: the browser keeps the old worker and the old version.
// The worker answers only from a complete cache of its own version, so a page never
// gets a mix of old and new files from it.

const MARKER = "/__offline-first-kit__/complete";

/** Throws unless `m` looks like { version, files: { "/path": "sha256 hex" }, shell?, networkOnly? }. */
export function validateManifest(m) {
  if (!m || typeof m !== "object") throw new TypeError("manifest must be an object");
  if (typeof m.version !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(m.version)) throw new TypeError("manifest.version must be 1-64 letters, digits, dots, dashes or underscores");
  if (!m.files || typeof m.files !== "object" || !Object.keys(m.files).length) throw new TypeError("manifest.files must list at least one file");
  for (const [path, hash] of Object.entries(m.files)) {
    if (!path.startsWith("/") || path.includes("..") || path.includes("?") || path.includes("#")) throw new TypeError(`bad path in manifest: ${path}`);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new TypeError(`bad sha256 for ${path}`);
  }
  if (m.shell !== undefined && !(m.shell in m.files)) throw new TypeError("manifest.shell must be one of manifest.files");
  if (m.networkOnly !== undefined && (!Array.isArray(m.networkOnly) || m.networkOnly.some((p) => typeof p !== "string" || !p.startsWith("/")))) {
    throw new TypeError("manifest.networkOnly must be a list of paths starting with /");
  }
  return m;
}

export const cacheName = (prefix, version) => `${prefix}${version}`;

export async function sha256Hex(data, subtle = globalThis.crypto.subtle) {
  const digest = new Uint8Array(await subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Path of the scope, e.g. "/" or "/app/", so manifest paths can be resolved against it. */
const scopeUrl = (scope) => new URL(scope);
const fileUrl = (scope, path) => new URL(path.slice(1), scopeUrl(scope)).href;

const digests = new WeakMap();

/**
 * SHA-256 of the manifest's file list (paths and hashes). Stored in the complete marker,
 * so a version name reused for other files is never taken for the old, complete copy.
 */
export function filesDigest(manifest, subtle = globalThis.crypto.subtle) {
  if (!digests.has(manifest)) {
    const list = Object.keys(manifest.files)
      .sort()
      .map((path) => `${path} ${manifest.files[path]}\n`)
      .join("");
    digests.set(manifest, sha256Hex(new TextEncoder().encode(list), subtle));
  }
  return digests.get(manifest);
}

/** True when the cache for this version exists and its complete marker names these exact files. */
export async function isComplete({ manifest, caches, prefix, scope, subtle }) {
  const name = cacheName(prefix, manifest.version);
  if (!(await caches.has(name))) return false;
  const cache = await caches.open(name);
  const marker = await cache.match(fileUrl(scope, MARKER));
  if (!marker) return false;
  try {
    const { files } = await marker.json();
    return files === (await filesDigest(manifest, subtle));
  } catch {
    return false;
  }
}

/**
 * Downloads and checks every file, then stores them as one version. Call it inside
 * `install` with event.waitUntil(). Returns the cache name.
 * @param {{ manifest: object, caches: CacheStorage, fetch?: typeof fetch, prefix: string, scope: string }} options
 */
export async function installVersion({ manifest, caches, fetch = globalThis.fetch, prefix, scope, subtle }) {
  validateManifest(manifest);
  const name = cacheName(prefix, manifest.version);
  if (await isComplete({ manifest, caches, prefix, scope, subtle })) return name;
  const responses = [];
  for (const [path, expected] of Object.entries(manifest.files)) {
    const url = fileUrl(scope, path);
    const response = await fetch(new Request(url, { cache: "reload", credentials: "same-origin", redirect: "error" }));
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    const body = await response.clone().arrayBuffer();
    const actual = await sha256Hex(body, subtle);
    if (actual !== expected) throw new Error(`${path}: the file on the server is not the one of version ${manifest.version}`);
    responses.push([url, response]);
  }
  await caches.delete(name); // a partial cache from an earlier, interrupted install
  const cache = await caches.open(name);
  try {
    for (const [url, response] of responses) await cache.put(url, response);
    const files = await filesDigest(manifest, subtle);
    await cache.put(fileUrl(scope, MARKER), new Response(JSON.stringify({ version: manifest.version, files }), { headers: { "content-type": "application/json" } }));
  } catch (error) {
    await caches.delete(name);
    throw error;
  }
  return name;
}

/**
 * Deletes the caches of other versions with the same prefix. Call it inside `activate`.
 * Returns the deleted names.
 */
export async function activateVersion({ manifest, caches, prefix }) {
  const keep = cacheName(prefix, manifest.version);
  const deleted = [];
  for (const name of await caches.keys()) {
    if (name.startsWith(prefix) && name !== keep) {
      await caches.delete(name);
      deleted.push(name);
    }
  }
  return deleted;
}

/**
 * The manifest file that answers this request, or null when the worker should not touch it.
 * - Same-origin GET of a manifest file: that file.
 * - Navigation inside the scope (not under networkOnly): the shell page.
 * - Anything else (API calls, other sites, writes): null.
 */
export function appFileFor(request, { manifest, scope }) {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  const base = scopeUrl(scope);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return null;
  const path = `/${url.pathname.slice(base.pathname.length)}`;
  if ((manifest.networkOnly ?? []).some((p) => path.startsWith(p))) return null;
  if (path in manifest.files) return path;
  if (request.mode === "navigate" && manifest.shell) return manifest.shell;
  return null;
}

/**
 * The cached answer for an app file of this version, or null (then use the network).
 * Only a complete cache is used.
 */
export async function cachedResponse(request, { manifest, caches, prefix, scope }) {
  const file = appFileFor(request, { manifest, scope });
  if (!file) return null;
  if (!(await isComplete({ manifest, caches, prefix, scope }))) return null;
  const cache = await caches.open(cacheName(prefix, manifest.version));
  return (await cache.match(fileUrl(scope, file))) ?? null;
}

/**
 * Wires a module service worker: install, activate, fetch, and a "skip-waiting" message
 * from the page (sent only when the user accepts the update).
 * @param {ServiceWorkerGlobalScope} sw usually `self`
 * @param {{ manifest: object, prefix?: string }} options
 */
export function serveVersion(sw, { manifest, prefix = "app-" }) {
  validateManifest(manifest);
  const opts = () => ({ manifest, caches: sw.caches, prefix, scope: sw.registration.scope, fetch: sw.fetch.bind(sw) });
  sw.addEventListener("install", (event) => event.waitUntil(installVersion(opts())));
  sw.addEventListener("activate", (event) => event.waitUntil(activateVersion(opts())));
  sw.addEventListener("fetch", (event) => {
    if (!appFileFor(event.request, { manifest, scope: sw.registration.scope })) return; // the browser handles it
    event.respondWith(
      cachedResponse(event.request, opts())
        .catch(() => null) // a broken cache must not break the page: use the network
        .then((hit) => hit ?? sw.fetch(event.request)),
    );
  });
  sw.addEventListener("message", (event) => {
    if (event.data?.type === "skip-waiting") sw.skipWaiting();
    if (event.data?.type === "version") event.source?.postMessage({ type: "version", version: manifest.version });
  });
}
