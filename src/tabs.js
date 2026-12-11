// Coordination between tabs (and the service worker) of the same site.
// Both helpers do nothing harmful when the browser lacks the API: the outbox stays
// correct through its leases, it only does a little more work.

/** Returned by a lock when another tab holds it. */
export const BUSY = Symbol("busy");

/**
 * A lock for createOutbox({ lock }): runs `run` only if no other tab or worker of this
 * site holds the lock named `name`; otherwise returns BUSY at once.
 * Without the Web Locks API it simply runs `run`.
 */
export function webLock(name, locks = globalThis.navigator?.locks) {
  if (!locks?.request) return (run) => run();
  return (run) => locks.request(name, { ifAvailable: true }, (held) => (held ? run() : BUSY));
}

/**
 * A BroadcastChannel to tell other tabs that something changed.
 * Returns { post(message), listen(fn) -> stop(), close() }; silent when unsupported.
 */
export function tabChannel(name, Channel = globalThis.BroadcastChannel) {
  if (typeof Channel !== "function") return { post() {}, listen: () => () => {}, close() {} };
  const channel = new Channel(name);
  return {
    post(message) {
      try {
        channel.postMessage(message);
      } catch {
        /* closed */
      }
    },
    listen(fn) {
      const handler = (event) => fn(event.data);
      channel.addEventListener("message", handler);
      return () => channel.removeEventListener("message", handler);
    },
    close: () => channel.close(),
  };
}
