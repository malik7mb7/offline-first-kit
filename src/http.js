// Sends one outbox entry with fetch and says what to do next.
//
// Every request carries `Idempotency-Key` (IETF draft-ietf-httpapi-idempotency-key-header),
// so a server that supports it can tell a retry from a new write. An entry with a
// `baseVersion` also carries `If-Match`, so the server can refuse to overwrite a newer copy.

/** @typedef {"done" | "retry" | "conflict" | "rejected" | "paused"} Outcome */

/**
 * What an HTTP status means for a queued write.
 * 2xx: sent. 409 and 412: the server has a different copy, ask the user.
 * 408, 425, 429 and 5xx: try again later.
 * 401, 407 and redirects (3xx, usually to a sign-in page): paused until the user signs in
 * again; the write keeps its key, because a redirect can come after the server applied it.
 * Other answers: rejected, kept for the user.
 * @returns {Outcome}
 */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return "done";
  if (status === 401 || status === 407 || (status >= 300 && status < 400)) return "paused";
  if (status === 409 || status === 412) return "conflict";
  if (status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)) return "retry";
  return "rejected";
}

/**
 * Milliseconds to wait from a Retry-After header (seconds or an HTTP date), or null.
 * Capped at one day.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null;
  const text = String(value).trim();
  let ms;
  if (/^\d+$/.test(text)) ms = Number(text) * 1000;
  else {
    if (!/GMT$/.test(text)) return null; // HTTP dates always end in GMT; Date.parse accepts too much
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), 86_400_000);
}

/** A string as an HTTP Structured Field string: quoted, with \ and " escaped. Printable ASCII only. */
export function sfString(value) {
  const text = String(value);
  if (!/^[\x20-\x7e]*$/.test(text)) throw new TypeError("Only printable ASCII can be sent in this header");
  return `"${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/**
 * The If-Match value for a base version. An entity tag as the server sent it
 * ("3" or W/"3") is used as is; a bare token (3, or abc-1) is quoted.
 */
export function entityTag(version) {
  const text = String(version).trim();
  if (/^(W\/)?"[\x21\x23-\x7e]*"$/.test(text)) return text;
  if (!/^[\x21\x23-\x7e]+$/.test(text)) throw new TypeError("baseVersion must be an entity tag or a token without quotes or spaces");
  return `"${text}"`;
}

const MAX_TEXT = 64 * 1024;

async function readBody(response) {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return null;
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, MAX_TEXT);
  }
}

/**
 * Makes a `send(entry)` function for createOutbox.
 * @param {object} [options]
 * @param {string} [options.base] base URL for relative entry URLs (default: the page's address)
 * @param {Record<string, string> | (() => Record<string, string>)} [options.headers] extra headers, e.g. authorization
 * @param {number} [options.timeoutMs] give up on one request after this long (keep it below the outbox lease)
 * @param {typeof fetch} [options.fetch]
 */
export function httpSender({ base = globalThis.location?.href, headers = {}, timeoutMs = 20_000, fetch = globalThis.fetch, now = Date.now } = {}) {
  return async function send(entry) {
    const extra = typeof headers === "function" ? headers() : headers;
    const h = new Headers(extra);
    h.set("accept", "application/json");
    h.set("idempotency-key", sfString(entry.key));
    if (entry.baseVersion != null) {
      try {
        h.set("if-match", entityTag(entry.baseVersion));
      } catch {
        return { outcome: "rejected", error: "baseVersion" };
      }
    }
    // redirect "manual": a redirect (often to a sign-in page) must never count as sent.
    const init = { method: entry.method, headers: h, credentials: "same-origin", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) };
    if (entry.body !== undefined) {
      h.set("content-type", "application/json");
      init.body = JSON.stringify(entry.body);
    }
    let response;
    try {
      response = await fetch(new URL(entry.url, base), init);
    } catch (error) {
      // fetch throws only when no answer arrived: offline, DNS, refused, timeout.
      return { outcome: "retry", network: true, error: error?.name === "TimeoutError" ? "timeout" : "network" };
    }
    if (response.type === "opaqueredirect" || response.redirected) {
      return { outcome: "paused", status: response.status || 302, body: null, error: "redirect" };
    }
    const outcome = classifyStatus(response.status);
    const body = await readBody(response);
    const result = { outcome, status: response.status, body };
    if (outcome === "retry") result.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now());
    return result;
  };
}
