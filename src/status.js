// What to tell the user about the connection and the outbox.
// The browser's online flag is only a hint (MDN: navigator.onLine "is inherently
// unreliable"), so the result of real requests counts too.

import { t, DIR } from "./i18n.js";

export const STATES = ["offline", "paused", "unreachable", "syncing", "attention", "waiting", "saved"];
const DAY = 86_400_000;

/**
 * "syncing" only while a write is really being sent (claimed by this or another tab).
 * @param {{ online: boolean, pending?: number, sending?: number, paused?: number,
 *   conflicts?: number, rejected?: number, network?: boolean|null }} s
 * @returns {"offline"|"paused"|"unreachable"|"syncing"|"attention"|"waiting"|"saved"}
 */
export function connectionState(s) {
  const pending = s.pending ?? 0;
  if (s.online === false) return "offline";
  if ((s.paused ?? 0) > 0) return "paused";
  if (pending > 0 && (s.sending ?? 0) > 0) return "syncing";
  if (pending > 0 && s.network === true) return "unreachable";
  if ((s.conflicts ?? 0) + (s.rejected ?? 0) > 0) return "attention";
  if (pending > 0) return "waiting";
  return "saved";
}

/** A tone for styling: "ok", "busy", "warn" or "error". */
export const TONE = { paused: "error", saved: "ok", syncing: "busy", waiting: "busy", offline: "warn", unreachable: "warn", attention: "error" };

/**
 * Everything a status line shows, in one language.
 * @returns {{ state: string, tone: string, lang: string, dir: string, title: string, lines: string[] }}
 */
export function describeStatus(lang, s, { now = Date.now(), numerals } = {}) {
  const state = connectionState(s);
  const lines = [];
  const detail = t(lang, `${state}_detail`);
  if (detail) lines.push(detail);
  const count = (key, n) => {
    if (n > 0) lines.push(t(lang, key, { n, numerals }));
  };
  count("pending", (s.pending ?? 0) + (s.paused ?? 0));
  count("conflicts", s.conflicts ?? 0);
  count("rejected", s.rejected ?? 0);
  if (s.oldest != null) count("old", Math.floor((now - s.oldest) / DAY));
  const l = lang === "ar" ? "ar" : "en";
  return { state, tone: TONE[state], lang: l, dir: DIR[l], title: t(l, state), lines };
}
