// Fakes for the tests: a clock, ids, and an in-memory server that honours idempotency keys.
// Every product and number here is made up.

/** A clock the test moves by hand. */
export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => (t += ms);
  return now;
}

/** Ids that are easy to read in failures: id-1, id-2, ... */
export function counter(prefix = "id") {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

/**
 * A fake API as a `send` function. It applies each idempotency key once.
 * `script` may queue answers: script.push("network") / ({ status: 503 }) / ...
 * Records every call in `calls` and every applied write in `applied`.
 */
export function fakeServer() {
  const applied = [];
  const calls = [];
  const seen = new Map();
  const script = [];
  let gate = null;
  const server = {
    applied,
    calls,
    script,
    /** Makes the next send wait until release() is called. */
    hold() {
      let release;
      const promise = new Promise((r) => (release = r));
      gate = promise;
      return release;
    },
    async send(entry) {
      calls.push({ key: entry.key, url: entry.url, body: entry.body });
      if (gate) {
        const g = gate;
        gate = null;
        await g;
      }
      const next = script.shift();
      if (next === "network") return { outcome: "retry", network: true, error: "network" };
      if (next === "throw") throw new Error("boom");
      if (next && next.apply !== true) return next;
      if (seen.has(entry.key)) return { outcome: "done", status: 201, body: seen.get(entry.key), replayed: true };
      const result = { n: applied.length + 1 };
      applied.push({ key: entry.key, url: entry.url, body: entry.body });
      seen.set(entry.key, result);
      if (next?.lose) return { outcome: "retry", network: true, error: "network" }; // applied, answer lost
      return { outcome: "done", status: 201, body: result };
    },
  };
  return server;
}

/** Waits until `check()` is true (polling), or fails after `ms`. */
export async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}
