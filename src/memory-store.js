// A key-value store kept in memory, with the same interface as idb-store.js.
// Used by the tests, and as a fallback where IndexedDB is missing (data is lost on reload).
//
// transaction(work) runs `work(tx)` alone: transactions never overlap. Changes are made
// on a copy and kept only if `work` finishes without throwing (all or nothing).
// Values are copied in and out with structuredClone, like IndexedDB does.

/**
 * @returns {{ transaction<T>(work: (tx: Tx) => Promise<T> | T): Promise<T> }}
 * where Tx has get(key), put(key, value), delete(key) and list(prefix).
 */
export function memoryStore() {
  let data = new Map();
  let queue = Promise.resolve();

  function transaction(work) {
    const run = queue.then(async () => {
      const draft = new Map(data);
      const tx = {
        get: async (key) => (draft.has(key) ? structuredClone(draft.get(key)) : undefined),
        put: async (key, value) => void draft.set(key, structuredClone(value)),
        delete: async (key) => void draft.delete(key),
        list: async (prefix = "") =>
          [...draft.keys()]
            .filter((key) => key.startsWith(prefix))
            .sort()
            .map((key) => structuredClone(draft.get(key))),
      };
      const result = await work(tx);
      data = draft;
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  return { transaction };
}
