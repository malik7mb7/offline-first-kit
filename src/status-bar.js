// Shows describeStatus() in an element. Screen readers announce changes politely
// (role="status"). The element gets lang and dir, so Arabic is laid out right to left
// even inside an English page.

import { describeStatus } from "./status.js";

/**
 * @param {HTMLElement} element
 * @param {{ lang?: string, numerals?: "latn"|"arab", now?: () => number }} [options]
 * @returns {{ update(snapshot: object): void, setLang(lang: string): void }}
 */
export function statusBar(element, { lang = "en", numerals, now = Date.now } = {}) {
  const doc = element.ownerDocument;
  element.setAttribute("role", "status");
  element.setAttribute("aria-live", "polite");
  element.setAttribute("aria-atomic", "true");
  let last = null;
  let shown = "";

  function render() {
    if (!last) return;
    const view = describeStatus(lang, last, { now: now(), numerals });
    // Unchanged text is not rendered again, so screen readers do not repeat it.
    const key = JSON.stringify(view);
    if (key === shown) return;
    shown = key;
    element.setAttribute("lang", view.lang);
    element.setAttribute("dir", view.dir);
    element.dataset.state = view.state;
    element.dataset.tone = view.tone;
    const title = doc.createElement("strong");
    title.textContent = view.title;
    const parts = [title];
    for (const line of view.lines) {
      const span = doc.createElement("span");
      span.textContent = line;
      parts.push(span);
    }
    element.replaceChildren(...parts);
  }

  return {
    update(snapshot) {
      last = snapshot;
      render();
    },
    setLang(next) {
      lang = next;
      render();
    },
  };
}
