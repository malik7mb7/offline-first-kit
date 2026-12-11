import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionState, describeStatus, STATES, TONE } from "../src/status.js";
import { t, formatNumber, MESSAGES } from "../src/i18n.js";
import { statusBar } from "../src/status-bar.js";

test("the state comes from the browser hint and from real requests", () => {
  assert.equal(connectionState({ online: false, pending: 3 }), "offline");
  assert.equal(connectionState({ online: true, pending: 2, syncing: true }), "waiting", "syncing only while a write is claimed");
  assert.equal(connectionState({ online: true, pending: 2, paused: 1 }), "paused");
  assert.equal(connectionState({ online: false, paused: 1 }), "offline");
  assert.equal(connectionState({ online: true, pending: 2, sending: 1 }), "syncing");
  assert.equal(connectionState({ online: true, pending: 2, network: true }), "unreachable");
  assert.equal(connectionState({ online: true, pending: 0, network: true }), "saved", "nothing to send: no alarm");
  assert.equal(connectionState({ online: true, pending: 0, conflicts: 1 }), "attention");
  assert.equal(connectionState({ online: true, pending: 1, rejected: 1 }), "attention");
  assert.equal(connectionState({ online: true, pending: 1 }), "waiting");
  assert.equal(connectionState({ online: true }), "saved");
  assert.equal(connectionState({ online: true, pending: 0, syncing: true }), "saved");
  for (const s of STATES) assert.ok(TONE[s], s);
});

test("every message exists in Arabic and English, and every state has a title", () => {
  assert.deepEqual(Object.keys(MESSAGES.ar).sort(), Object.keys(MESSAGES.en).sort());
  for (const state of STATES) {
    for (const lang of ["ar", "en"]) assert.ok(MESSAGES[lang][state], `${lang} ${state}`);
  }
  for (const [key, value] of Object.entries(MESSAGES.ar)) {
    if (typeof value === "object") assert.deepEqual(Object.keys(value).sort(), ["few", "many", "one", "other", "two", "zero"], key);
  }
});

test("Arabic plurals: zero, one, two, few, many, other", () => {
  const ar = (n) => t("ar", "pending", { n });
  assert.equal(ar(0), "لا توجد تغييرات بانتظار الإرسال.");
  assert.equal(ar(1), "تغيير واحد بانتظار الإرسال.");
  assert.equal(ar(2), "تغييران بانتظار الإرسال.");
  assert.equal(ar(3), "3 تغييرات بانتظار الإرسال.");
  assert.equal(ar(10), "10 تغييرات بانتظار الإرسال.");
  assert.equal(ar(11), "11 تغييراً بانتظار الإرسال.");
  assert.equal(ar(99), "99 تغييراً بانتظار الإرسال.");
  assert.equal(ar(100), "100 تغيير بانتظار الإرسال.");
  assert.equal(ar(103), "103 تغييرات بانتظار الإرسال.");
  assert.equal(t("ar", "old", { n: 2 }), "ينتظر أقدم تغيير منذ يومين. لا تمسح بيانات هذا المتصفح قبل إرساله.");
  assert.equal(t("ar", "rejected", { n: 12 }), "رفض الخادم 12 تغييراً.");
});

test("English plurals, and Arabic-Indic digits on request", () => {
  assert.equal(t("en", "pending", { n: 1 }), "1 change is waiting to be sent.");
  assert.equal(t("en", "pending", { n: 1500 }), "1,500 changes are waiting to be sent.");
  assert.equal(t("ar", "pending", { n: 5, numerals: "arab" }), "٥ تغييرات بانتظار الإرسال.");
  assert.equal(formatNumber("ar", 1234), "1,234");
  assert.equal(formatNumber("ar", 1234, { numerals: "arab" }), "١٬٢٣٤");
});

test("unknown languages fall back to English, unknown keys to the key", () => {
  assert.equal(t("fr", "offline"), "Offline");
  assert.equal(t("en", "no-such-key"), "no-such-key");
});

test("describeStatus gives title, lines, direction and tone", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  const s = { online: false, pending: 2, conflicts: 1, rejected: 0, oldest: now - 3 * 86_400_000 };
  const ar = describeStatus("ar", s, { now });
  assert.equal(ar.state, "offline");
  assert.equal(ar.dir, "rtl");
  assert.equal(ar.lang, "ar");
  assert.equal(ar.tone, "warn");
  assert.equal(ar.title, "غير متصل");
  assert.deepEqual(ar.lines, [
    "تُحفَظ التغييرات على هذا الجهاز وتُرسَل عند عودة الاتصال.",
    "تغييران بانتظار الإرسال.",
    "تغيير واحد يتعارض مع نسخة أحدث على الخادم.",
    "ينتظر أقدم تغيير منذ 3 أيام. لا تمسح بيانات هذا المتصفح قبل إرساله.",
  ]);
  const en = describeStatus("en", { online: true, pending: 0 }, { now });
  assert.deepEqual(en, { state: "saved", tone: "ok", lang: "en", dir: "ltr", title: "Online, all changes sent", lines: [] });
  const fresh = describeStatus("en", { online: true, pending: 1, oldest: now - 1000 }, { now });
  assert.deepEqual(fresh.lines, ["They will be sent automatically.", "1 change is waiting to be sent."]);
});

/** Just enough DOM for statusBar. */
function fakeElement() {
  const doc = { createElement: (tag) => ({ tag, textContent: "" }) };
  return {
    ownerDocument: doc,
    attributes: {},
    dataset: {},
    children: [],
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
  };
}

test("statusBar renders an accessible status in the chosen language", () => {
  const element = fakeElement();
  const bar = statusBar(element, { lang: "ar", now: () => 0 });
  assert.equal(element.attributes.role, "status");
  assert.equal(element.attributes["aria-live"], "polite");
  assert.equal(element.children.length, 0, "nothing until the first update");
  bar.update({ online: true, pending: 1, network: true });
  assert.equal(element.attributes.dir, "rtl");
  assert.equal(element.attributes.lang, "ar");
  assert.equal(element.dataset.state, "unreachable");
  assert.equal(element.dataset.tone, "warn");
  assert.equal(element.children[0].tag, "strong");
  assert.equal(element.children[0].textContent, "تعذّر الوصول إلى الخادم");
  bar.setLang("en");
  assert.equal(element.attributes.dir, "ltr");
  assert.equal(element.children[0].textContent, "Cannot reach the server");
  assert.equal(element.children.at(-1).textContent, "1 change is waiting to be sent.");
});

test("statusBar does not render the same text again (screen readers would repeat it)", () => {
  const element = fakeElement();
  let renders = 0;
  const replace = element.replaceChildren.bind(element);
  element.replaceChildren = (...nodes) => (renders++, replace(...nodes));
  const bar = statusBar(element, { lang: "en", now: () => 0 });
  bar.update({ online: true, pending: 1, network: true });
  bar.update({ online: true, pending: 1, network: true, nextAt: 5 });
  assert.equal(renders, 1);
  bar.update({ online: true, pending: 2, network: true });
  assert.equal(renders, 2);
});

test("paused writes are explained in both languages and count as waiting", () => {
  const en = describeStatus("en", { online: true, pending: 1, paused: 1 }, { now: 0 });
  assert.equal(en.state, "paused");
  assert.equal(en.title, "Sign in again to send changes");
  assert.ok(en.lines.some((l) => l.includes("2")), en.lines.join(" | "));
  assert.equal(describeStatus("ar", { online: true, paused: 1 }, { now: 0 }).title, "سجّل الدخول مجدداً لإرسال التغييرات");
});
