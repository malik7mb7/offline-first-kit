// A key-value store in IndexedDB with the interface of memory-store.js.
//
// transaction(work) runs `work(tx)` inside one readwrite transaction with
// durability "strict": the browser reports success only after the data is on disk.
// If `work` throws, the transaction is aborted and nothing is written.
//
// Rule for `work`: await only tx.get / tx.put / tx.delete / tx.list. Awaiting anything
// else (fetch, timers) lets IndexedDB close the transaction early.

const STORE = "kv";

function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * @param {string} [name] database name; use one per app.
 * @param {{ indexedDB?: IDBFactory }} [options]
 */
export function idbStore(name = "offline-first-kit", { indexedDB = globalThis.indexedDB } = {}) {
  if (!indexedDB) throw new Error("IndexedDB is not available here");
  let opening = null;

  function open() {
    if (!opening) {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      opening = done(request).then((db) => {
        // Another tab wants to upgrade or delete the database: let it, and reopen next time.
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        db.onclose = () => {
          opening = null;
        };
        return db;
      });
      opening.catch(() => {
        opening = null;
      });
    }
    return opening;
  }

  async function transaction(work) {
    const db = await open();
    const t = db.transaction(STORE, "readwrite", { durability: "strict" });
    const finished = new Promise((resolve, reject) => {
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error ?? new DOMException("Transaction aborted", "AbortError"));
    });
    const raw = t.objectStore(STORE);
    const tx = {
      get: (key) => done(raw.get(key)),
      put: (key, value) => done(raw.put(value, key)).then(() => undefined),
      delete: (key) => done(raw.delete(key)).then(() => undefined),
      list: (prefix = "") => done(raw.getAll(IDBKeyRange.bound(prefix, `${prefix}￿`))),
    };
    let result;
    try {
      result = await work(tx);
    } catch (error) {
      finished.catch(() => {});
      try {
        t.abort();
      } catch {
        /* already finished */
      }
      throw error;
    }
    await finished;
    return result;
  }

  /** Resolves when the database is open; rejects if it cannot be (private mode, blocked, broken). */
  const ready = () => open().then(() => undefined);

  return { transaction, ready };
}

/**
 * Opens the database first, so a failure shows up here (and the caller can fall back to
 * memoryStore()) instead of at the first write.
 */
export async function openIdbStore(name, options) {
  const store = idbStore(name, options);
  await store.ready();
  return store;
}
