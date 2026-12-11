// Page side of the versioned cache: registers the worker, says when a new version is
// ready, and switches only when the user accepts. Then every open tab reloads, so no
// page keeps running old code next to the new worker.

/**
 * @param {string} url the worker script, e.g. "./sw.js"
 * @param {object} [options]
 * @param {(apply: () => void) => void} [options.onUpdateReady] called when a checked new version waits; call apply() to switch
 * @param {() => void} [options.reload] what to do when the new version takes over (default: location.reload())
 * @returns {Promise<ServiceWorkerRegistration | null>} null when service workers are unavailable
 */
export async function registerApp(url, { onUpdateReady = () => {}, reload = () => globalThis.location.reload(), container = globalThis.navigator?.serviceWorker } = {}) {
  if (!container?.register) return null;
  const registration = await container.register(url, { type: "module", scope: "./" });
  // A page opened before any worker existed has no controller. The worker does not take
  // it over (no clients.claim()), so it keeps loading from the network, is never offered
  // an update and is not reloaded; it runs from the worker after its next load.
  const hadController = Boolean(container.controller);
  let reloading = false;

  container.addEventListener("controllerchange", () => {
    // The first install takes no control (no clients.claim), so this means an update.
    if (!hadController || reloading) return;
    reloading = true;
    reload();
  });

  const offer = (worker) => {
    if (!worker || !container.controller) return;
    onUpdateReady(() => worker.postMessage({ type: "skip-waiting" }));
  };
  if (registration.waiting) offer(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => {
      if (worker.state === "installed") offer(worker);
    });
  });
  return registration;
}

/** Asks the browser to keep this site's data under storage pressure. Resolves true or false. */
export async function askPersistence(storage = globalThis.navigator?.storage) {
  try {
    return (await storage?.persisted?.()) || (await storage?.persist?.()) || false;
  } catch {
    return false;
  }
}
