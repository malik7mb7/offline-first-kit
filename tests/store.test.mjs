import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { memoryStore } from "../src/memory-store.js";
import { idbStore } from "../src/idb-store.js";

test("memoryStore: a failed transaction changes nothing", async () => {
  const store = memoryStore();
  await store.transaction((tx) => tx.put("a", 1));
  await assert.rejects(
    store.transaction(async (tx) => {
      await tx.put("a", 2);
      await tx.put("b", 3);
      throw new Error("stop");
    }),
    /stop/,
  );
  assert.deepEqual(await store.transaction(async (tx) => [await tx.get("a"), await tx.get("b")]), [1, undefined]);
});

test("memoryStore: transactions never overlap", async () => {
  const store = memoryStore();
  await store.transaction((tx) => tx.put("n", 0));
  const bump = () =>
    store.transaction(async (tx) => {
      const n = await tx.get("n");
      await new Promise((r) => setTimeout(r, 1));
      await tx.put("n", n + 1);
    });
  await Promise.all(Array.from({ length: 20 }, bump));
  assert.equal(await store.transaction((tx) => tx.get("n")), 20);
});

test("memoryStore: values are copies; list is sorted by key and filtered by prefix", async () => {
  const store = memoryStore();
  const value = { x: [1] };
  await store.transaction(async (tx) => {
    await tx.put("e:2", { n: 2 });
    await tx.put("e:1", { n: 1 });
    await tx.put("meta", value);
  });
  value.x.push(2);
  const got = await store.transaction((tx) => tx.get("meta"));
  assert.deepEqual(got, { x: [1] });
  got.x.push(3);
  assert.deepEqual(await store.transaction((tx) => tx.get("meta")), { x: [1] });
  assert.deepEqual(await store.transaction((tx) => tx.list("e:")), [{ n: 1 }, { n: 2 }]);
  await store.transaction((tx) => tx.delete("e:1"));
  assert.deepEqual(await store.transaction((tx) => tx.list("e:")), [{ n: 2 }]);
});

test("idbStore needs IndexedDB (the browser part is checked by hand in a browser)", () => {
  assert.throws(() => idbStore("x", { indexedDB: undefined }), /IndexedDB is not available/);
});

test("package: every export and file pattern points at real files", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  for (const target of Object.values(pkg.exports)) await readFile(target);
  await readFile(pkg.bin["offline-first-manifest"]);
  const mod = await import("../src/index.js");
  for (const name of ["createOutbox", "idbStore", "memoryStore", "httpSender", "webLock", "tabChannel", "startAutoSync", "statusBar", "describeStatus", "registerApp", "askPersistence", "t"]) {
    assert.equal(typeof mod[name], "function", name);
  }
  assert.equal(pkg.dependencies, undefined, "no dependencies");
  const attributes = await readFile(".gitattributes", "utf8");
  assert.doesNotMatch(attributes, /^(src|scripts|package\.json)\S*\s+export-ignore/m);
});
