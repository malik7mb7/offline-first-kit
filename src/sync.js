// Replays the outbox by itself: at start, when the browser says it is online again,
// when the tab becomes visible, when the next retry is due, and when another tab changed
// something. Background Sync, where the browser has it, is only an extra trigger.

const POLL_MS = 30_000;

/**
 * @param {object} options
 * @param {ReturnType<import("./outbox.js").createOutbox>} options.outbox
 * @param {(snapshot: object) => void | Promise<void>} [options.onUpdate] gets { online, ...outbox.summary() };
 *   calls never overlap, and only the newest snapshot is delivered
 * @param {{ post: Function, listen: Function }} [options.channel] from tabs.tabChannel()
 * @param {string} [options.syncTag] Background Sync tag to register after add() (needs a service worker)
 */
export function startAutoSync({
  outbox,
  onUpdate = () => {},
  channel = null,
  syncTag = null,
  win = globalThis.window,
  doc = globalThis.document,
  nav = globalThis.navigator,
  setTimer = globalThis.setTimeout.bind(globalThis),
  clearTimer = globalThis.clearTimeout.bind(globalThis),
  now = Date.now,
  pollMs = POLL_MS,
}) {
  let timer = null;
  let stopped = false;
  const stops = [];
  // Serialised delivery: one onUpdate at a time, and a newer snapshot replaces a waiting one.
  let delivering = null;
  let waiting = null;

  const online = () => nav?.onLine !== false;

  function deliver(snapshot) {
    waiting = snapshot;
    if (delivering) return delivering;
    delivering = (async () => {
      while (waiting && !stopped) {
        const next = waiting;
        waiting = null;
        try {
          await onUpdate(next);
        } catch {
          /* a failing view must not stop syncing */
        }
      }
      delivering = null;
    })();
    return delivering;
  }

  /** Reads the outbox and hands a snapshot to onUpdate. */
  async function refresh() {
    const summary = await outbox.summary();
    const snapshot = { online: online(), ...summary };
    if (!stopped) deliver(snapshot);
    return snapshot;
  }

  function schedule(summary) {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (stopped || summary.pending === 0) return;
    const due = summary.nextAt === null ? now() + pollMs : Math.min(summary.nextAt, now() + pollMs);
    timer = setTimer(() => kick({ soon: false }).catch(() => {}), Math.max(250, due - now()));
  }

  /**
   * Replays now (unless stopped), then updates the status and plans the next try.
   * By default writes that wait only because the network was down are tried at once
   * (the user acted, or the connection came back); the timer passes { soon: false }.
   */
  async function kick({ soon = true } = {}) {
    if (stopped) return null;
    let result = null;
    try {
      result = await outbox.flush({ soon });
    } catch (error) {
      result = { error };
    }
    try {
      schedule(await refresh());
    } catch (error) {
      result ??= { error };
    }
    return result;
  }

  /** Queues a write and tries to send it at once. (Other tabs hear of it through outbox's onChange.) */
  async function add(write) {
    const entry = await outbox.add(write);
    if (syncTag) Promise.resolve(nav?.serviceWorker?.ready).then((reg) => reg?.sync?.register(syncTag)).catch(() => {});
    kick().catch(() => {});
    return entry;
  }

  const safe = (fn) => () => {
    Promise.resolve()
      .then(fn)
      .catch(() => {});
  };
  const on = (target, type, fn) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn);
    stops.push(() => target.removeEventListener(type, fn));
  };
  on(win, "online", safe(() => kick()));
  on(win, "offline", safe(refresh));
  on(
    doc,
    "visibilitychange",
    safe(() => (doc.visibilityState === "visible" ? kick() : null)),
  );
  if (channel) stops.push(channel.listen(safe(() => refresh().then(schedule))));

  kick().catch(() => {});

  return {
    kick,
    add,
    refresh,
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      for (const stop of stops) stop();
    },
  };
}

/**
 * For a service worker's `sync` event: event.waitUntil(replayForSync(outbox)).
 * Throws while writes still wait to be sent (or another tab is sending), so the browser
 * schedules the sync again. Conflicts, refusals and paused writes need the user, not a retry.
 */
export async function replayForSync(outbox) {
  const result = await outbox.flush({ soon: true });
  const { pending } = await outbox.summary();
  if (result.busy || pending > 0) throw new Error(`${pending} writes are still waiting to be sent`);
  return result;
}
