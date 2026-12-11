import { test } from "node:test";
import assert from "node:assert/strict";
import { registerApp, askPersistence } from "../src/sw-client.js";

function fakeContainer({ controller = {}, waiting = null } = {}) {
  const registration = Object.assign(new EventTarget(), { waiting, installing: null });
  const container = Object.assign(new EventTarget(), {
    controller,
    registered: null,
    async register(url, options) {
      this.registered = { url, options };
      return registration;
    },
  });
  return { container, registration };
}

function fakeWorker() {
  const worker = Object.assign(new EventTarget(), { state: "installing", messages: [] });
  worker.postMessage = (m) => worker.messages.push(m);
  return worker;
}

test("no service worker support: returns null", async () => {
  assert.equal(await registerApp("./sw.js", { container: undefined }), null);
});

test("registers a module worker", async () => {
  const { container } = fakeContainer();
  await registerApp("./sw.js", { container });
  assert.deepEqual(container.registered, { url: "./sw.js", options: { type: "module", scope: "./" } });
});

test("offers a checked new version and switches only when asked", async () => {
  const { container, registration } = fakeContainer();
  let apply = null;
  let reloads = 0;
  await registerApp("./sw.js", { container, onUpdateReady: (fn) => (apply = fn), reload: () => reloads++ });
  const worker = fakeWorker();
  registration.installing = worker;
  registration.dispatchEvent(new Event("updatefound"));
  worker.state = "installed";
  worker.dispatchEvent(new Event("statechange"));
  assert.equal(typeof apply, "function");
  assert.deepEqual(worker.messages, [], "nothing happens without the user");
  apply();
  assert.deepEqual(worker.messages, [{ type: "skip-waiting" }]);
  container.dispatchEvent(new Event("controllerchange"));
  container.dispatchEvent(new Event("controllerchange"));
  assert.equal(reloads, 1, "reloads once");
});

test("a version already waiting (accepted in no tab yet) is offered at load", async () => {
  const waiting = fakeWorker();
  const { container } = fakeContainer({ waiting });
  let offered = 0;
  await registerApp("./sw.js", { container, onUpdateReady: () => offered++ });
  assert.equal(offered, 1);
});

test("the first install is not an update: no offer, no reload", async () => {
  const { container, registration } = fakeContainer({ controller: null });
  let offered = 0;
  let reloads = 0;
  await registerApp("./sw.js", { container, onUpdateReady: () => offered++, reload: () => reloads++ });
  const worker = fakeWorker();
  registration.installing = worker;
  registration.dispatchEvent(new Event("updatefound"));
  worker.state = "installed";
  worker.dispatchEvent(new Event("statechange"));
  container.dispatchEvent(new Event("controllerchange"));
  assert.equal(offered, 0);
  assert.equal(reloads, 0);
});

test("askPersistence: already persistent, granted, refused, missing, failing", async () => {
  assert.equal(await askPersistence({ persisted: async () => true, persist: async () => false }), true);
  assert.equal(await askPersistence({ persisted: async () => false, persist: async () => true }), true);
  assert.equal(await askPersistence({ persisted: async () => false, persist: async () => false }), false);
  assert.equal(await askPersistence(undefined), false);
  assert.equal(await askPersistence({ persisted: async () => { throw new Error("x"); } }), false);
});
