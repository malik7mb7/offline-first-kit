// The outbox: writes are saved on the device first, then sent, in order, when possible.
//
// Safety rules:
// - Every entry has an idempotency key, made once and reused for every retry of the
//   same write. A server that honours it never applies the write twice.
// - Writes to the same `group` (by default the URL) are sent one after another. A later
//   write never overtakes an earlier one that is waiting, in conflict or rejected.
// - A conflict (409/412) or a rejection is kept and reported. The outbox never retries
//   it or overwrites the server by itself; `resolve()` decides.
// - "Paused" (401, sign-in redirect): the queue stops until `resume()`, keys unchanged.
// - A write that may already be applied (a try ended without a clear answer) keeps its
//   key for ever, even when the user sends it again, so it can never be applied twice.
// - Several tabs can share one store. An entry is claimed with a lease inside a store
//   transaction before it is sent, so two tabs never send it at the same time. If a tab
//   dies while sending, the lease runs out and another tab sends it again with the same
//   key. An optional lock (Web Locks) also keeps a second tab from replaying at all.

export class OutboxError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "OutboxError";
    this.code = code;
  }
}

const METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const PREFIX = "e:";
const SEQ = "meta:seq";
const MAX_STILL_RUNNING = 3;
const OUTCOMES = new Set(["done", "retry", "conflict", "rejected", "paused"]);
const slot = (seq) => `${PREFIX}${String(seq).padStart(16, "0")}`;

export const DEFAULTS = Object.freeze({
  leaseMs: 30_000,
  baseDelayMs: 2_000,
  maxDelayMs: 300_000,
  maxEntries: 500,
  maxBodyBytes: 256 * 1024,
});

/** Full-jitter exponential backoff: a random wait between half and all of base * 2^(attempts-1), capped. */
export function backoffDelay(attempts, { baseDelayMs = DEFAULTS.baseDelayMs, maxDelayMs = DEFAULTS.maxDelayMs } = {}, random = Math.random) {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, Math.min(attempts - 1, 30)));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

const randomId = () => globalThis.crypto.randomUUID();

/**
 * @param {object} options
 * @param {{ transaction: Function }} options.store memoryStore() or idbStore(name)
 * @param {(entry: object) => Promise<{outcome: string, status?: number, body?: any, retryAfterMs?: number|null, network?: boolean, error?: string}>} options.send
 * @param {(run: () => Promise<any>) => Promise<any>} [options.lock] runs `run` alone across tabs, or returns tabs.BUSY
 * @param {() => void} [options.onChange] called after the stored entries changed (e.g. to tell other tabs)
 */
export function createOutbox({
  store,
  send,
  lock = (run) => run(),
  onChange = () => {},
  owner = randomId(),
  now = Date.now,
  random = Math.random,
  uuid = randomId,
  ...options
}) {
  if (!store?.transaction) throw new TypeError("createOutbox needs a store");
  if (typeof send !== "function") throw new TypeError("createOutbox needs a send function");
  const config = { ...DEFAULTS, ...options };
  let flushing = null;
  let lastNetwork = null; // null: unknown, true: the last attempt got no answer, false: it got one

  const sorted = (list) => list.sort((a, b) => a.seq - b.seq);

  async function add({ method = "POST", url, body, group, baseVersion, label } = {}) {
    method = String(method).toUpperCase();
    if (!METHODS.has(method)) throw new OutboxError("method", `Only ${[...METHODS].join(", ")} can be queued`);
    if (typeof url !== "string" || !url) throw new OutboxError("url", "url must be a non-empty string");
    let size = 0;
    if (body !== undefined) {
      const json = JSON.stringify(body);
      if (json === undefined) throw new OutboxError("body", "body must be JSON");
      size = new TextEncoder().encode(json).length;
      if (size > config.maxBodyBytes) throw new OutboxError("tooLarge", `body is larger than ${config.maxBodyBytes} bytes`);
      body = JSON.parse(json); // store exactly what will be sent
    }
    const entry = await store.transaction(async (tx) => {
      const count = (await tx.list(PREFIX)).length;
      if (count >= config.maxEntries) throw new OutboxError("full", `The outbox already holds ${count} writes`);
      const seq = ((await tx.get(SEQ)) ?? 0) + 1;
      const item = {
        id: uuid(),
        key: uuid(),
        seq,
        createdAt: now(),
        method,
        url,
        body,
        size,
        group: group == null ? url : String(group),
        baseVersion: baseVersion ?? null,
        label: label ?? null,
        state: "pending",
        attempts: 0,
        nextAt: 0,
        lease: null,
        lastStatus: null,
        lastError: null,
        answer: null,
        maybeApplied: false,
        unanswered: false,
        stillRunning: 0,
      };
      await tx.put(SEQ, seq);
      await tx.put(slot(seq), item);
      return item;
    });
    onChange();
    return entry;
  }

  const list = () => store.transaction(async (tx) => sorted(await tx.list(PREFIX)));

  /**
   * Claims the first entry that may be sent now, or returns null.
   * `soon`: an entry that waits only because the network was down (no HTTP answer) may go
   * before its planned time; waits the server asked for (503, Retry-After) are kept.
   * `skip`: entries already tried in this run (each is tried at most once per run).
   */
  function claimNext(soon, skip) {
    return store.transaction(async (tx) => {
      const at = now();
      const blocked = new Set();
      for (const entry of sorted(await tx.list(PREFIX))) {
        if (blocked.has(entry.group)) continue;
        const leased = entry.lease && entry.lease.until > at;
        const early = soon && entry.lastStatus === null;
        if (skip.has(entry.id) || entry.state !== "pending" || (entry.nextAt > at && !early) || leased) {
          blocked.add(entry.group);
          continue;
        }
        entry.lease = { owner, token: uuid(), until: at + config.leaseMs };
        entry.attempts += 1;
        await tx.put(slot(entry.seq), entry);
        return entry;
      }
      return null;
    });
  }

  /** Records what happened to a claimed entry. Does nothing if the claim was lost meanwhile. */
  function settle(claimed, result) {
    return store.transaction(async (tx) => {
      const entry = await tx.get(slot(claimed.seq));
      if (!entry || entry.lease?.token !== claimed.lease.token) return "lost";
      let outcome = OUTCOMES.has(result?.outcome) ? result.outcome : "retry";
      // The idempotency draft answers 409 while the first request with this key is still
      // running. If the last try got no answer (timeout, cut connection), a 409 most likely
      // means that, so wait and ask again (at most 3 times) before calling it a conflict.
      // `unanswered` stays set for this key once any try ended without a clear answer.
      if (result.status == null || result.error === "redirect") entry.unanswered = true;
      if (outcome === "conflict" && result.status === 409 && entry.attempts > 1 && entry.unanswered && (entry.stillRunning ?? 0) < MAX_STILL_RUNNING) {
        entry.stillRunning = (entry.stillRunning ?? 0) + 1;
        entry.maybeApplied = true;
        entry.lease = null;
        entry.lastStatus = 409;
        entry.lastError = "still running";
        entry.nextAt = now() + Math.max(result.retryAfterMs ?? backoffDelay(entry.attempts, config, random), 1000);
        await tx.put(slot(entry.seq), entry);
        return "retry";
      }
      if (outcome === "done") {
        await tx.delete(slot(entry.seq));
        return outcome;
      }
      entry.lease = null;
      entry.lastStatus = result.status ?? null;
      entry.lastError = result.error ?? null;
      // The write may already be applied when this try ended without a clear answer: no
      // HTTP status, a redirect, or a 409 that kept saying "still running". A clear refusal
      // (any other non-2xx status) means it was not applied under this key.
      entry.maybeApplied =
        entry.lastStatus === null || result.error === "redirect" || (outcome === "conflict" && entry.lastStatus === 409 && Boolean(entry.unanswered));
      if (outcome === "retry") {
        const wait = result.retryAfterMs ?? backoffDelay(entry.attempts, config, random);
        entry.nextAt = now() + Math.max(wait, 1000);
      } else {
        entry.state = outcome;
        entry.answer = result.body ?? null;
      }
      await tx.put(slot(entry.seq), entry);
      return outcome;
    });
  }

  async function replay(soon) {
    const counts = { sent: 0, retry: 0, conflict: 0, rejected: 0, paused: 0, lost: 0 };
    const tried = new Set();
    for (;;) {
      const entry = await claimNext(soon, tried);
      if (entry) tried.add(entry.id);
      if (!entry) break;
      onChange();
      let result;
      try {
        result = await send(entry);
      } catch (error) {
        result = { outcome: "retry", error: String(error?.message ?? error) };
      }
      // A custom send() without a return value is retried like one that throws.
      if (!result || typeof result !== "object") result = { outcome: "retry", error: "send returned no result" };
      if (result && "network" in result) lastNetwork = Boolean(result.network);
      else lastNetwork = false;
      const outcome = await settle(entry, result);
      counts[outcome === "done" ? "sent" : outcome] += 1;
      onChange();
      if (outcome === "retry" && result?.network) break; // no connection: the rest would fail too
      if (outcome === "paused") break; // signed out: the rest would fail too
    }
    return counts;
  }

  /**
   * Sends everything that may be sent now. Returns counts, or { busy: true } when
   * another tab is replaying. Calls while a replay runs in this tab share it.
   * { soon: true } (after the connection came back, or a user action) also tries writes
   * that wait only because the network was down.
   */
  function flush({ soon = false } = {}) {
    if (!flushing) {
      flushing = Promise.resolve()
        .then(() => lock(() => replay(soon)))
        .then((result) => (result && typeof result === "object" && "sent" in result ? result : { busy: true }))
        .finally(() => {
          flushing = null;
        });
    }
    return flushing;
  }

  /**
   * Decides about an entry in conflict, rejected or paused. Entries still waiting are
   * refused (code "pending"): they are sent by themselves.
   * - { action: "discard" }: delete it; the server copy stays.
   * - { action: "retry", body?, baseVersion? }: send it again, optionally changed (for
   *   example with the server's version to overwrite on purpose).
   * Keys: after a clear refusal (a definite non-2xx answer) the write was not applied, so
   * the retry is a new request with a new key. If it may already be applied
   * (`maybeApplied`: the last try had no clear answer) or is paused, the key is kept, so the server can recognise it; changing its body is then refused (code
   * "mayBeApplied"), because the same key with another body is a different request.
   */
  async function resolve(id, { action, body, baseVersion } = {}) {
    if (action !== "discard" && action !== "retry") throw new OutboxError("action", 'action must be "discard" or "retry"');
    if (body !== undefined) {
      const json = JSON.stringify(body);
      if (json === undefined) throw new OutboxError("body", "body must be JSON");
      if (new TextEncoder().encode(json).length > config.maxBodyBytes) throw new OutboxError("tooLarge", "body is too large");
      body = JSON.parse(json);
    }
    const result = await store.transaction(async (tx) => {
      const entry = (await tx.list(PREFIX)).find((e) => e.id === id);
      if (!entry) throw new OutboxError("missing", "No such entry");
      if (entry.lease && entry.lease.until > now()) throw new OutboxError("busy", "This entry is being sent right now");
      if (entry.state === "pending") throw new OutboxError("pending", "This entry is still waiting to be sent");
      if (action === "discard") {
        await tx.delete(slot(entry.seq));
        return null;
      }
      const keepKey = Boolean(entry.maybeApplied) || entry.state === "paused";
      if (keepKey && body !== undefined && JSON.stringify(body) !== JSON.stringify(entry.body)) {
        throw new OutboxError("mayBeApplied", "This write may already be applied; send it unchanged or discard it");
      }
      if (body !== undefined) {
        entry.body = body;
        entry.size = new TextEncoder().encode(JSON.stringify(body)).length;
      }
      if (baseVersion !== undefined) entry.baseVersion = baseVersion;
      if (!keepKey) Object.assign(entry, { key: uuid(), attempts: 0, unanswered: false });
      Object.assign(entry, { state: "pending", stillRunning: 0, nextAt: 0, lease: null, lastStatus: null, lastError: null, answer: null });
      await tx.put(slot(entry.seq), entry);
      return entry;
    });
    onChange();
    return result;
  }

  /** After the user signed in again: every paused write waits to be sent again, same keys. */
  async function resume() {
    const n = await store.transaction(async (tx) => {
      let count = 0;
      for (const entry of await tx.list(PREFIX)) {
        if (entry.state !== "paused") continue;
        Object.assign(entry, { state: "pending", nextAt: 0, lastError: null, answer: null });
        await tx.put(slot(entry.seq), entry);
        count += 1;
      }
      return count;
    });
    if (n) onChange();
    return n;
  }

  /** Counts for a status line. `oldest` is the creation time of the oldest entry, or null. */
  async function summary() {
    const entries = await list();
    const at = now();
    const s = { total: entries.length, pending: 0, sending: 0, conflicts: 0, rejected: 0, paused: 0, nextAt: null, oldest: entries[0]?.createdAt ?? null, network: lastNetwork };
    for (const e of entries) {
      if (e.state === "conflict") s.conflicts += 1;
      else if (e.state === "rejected") s.rejected += 1;
      else if (e.state === "paused") s.paused += 1;
      else {
        s.pending += 1;
        if (e.lease && e.lease.until > at) s.sending += 1;
        else if (e.nextAt > at && (s.nextAt === null || e.nextAt < s.nextAt)) s.nextAt = e.nextAt;
      }
    }
    return s;
  }

  return { add, list, flush, resolve, resume, summary, owner };
}
