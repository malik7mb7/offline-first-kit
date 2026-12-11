// Interface text in formal Arabic (MSA) and English.
// Counted phrases use Intl.PluralRules: Arabic has six forms
// (zero, one, two, few = 3-10, many = 11-99, other = 100+ and fractions).

export const LANGS = ["ar", "en"];
export const DIR = { ar: "rtl", en: "ltr" };

export const MESSAGES = {
  en: {
    offline: "Offline",
    offline_detail: "Changes are saved on this device and will be sent when the connection returns.",
    paused: "Sign in again to send changes",
    paused_detail: "The server asked for a new sign-in. Changes are kept on this device and will be sent after you sign in.",
    unreachable: "Cannot reach the server",
    unreachable_detail: "The device seems connected, but the server does not answer. Changes are kept and will be sent later.",
    syncing: "Sending changes…",
    syncing_detail: "Please keep this page open until sending finishes.",
    waiting: "Online, changes waiting",
    waiting_detail: "They will be sent automatically.",
    attention: "Some changes need your decision",
    attention_detail: "The server did not accept them. Nothing was overwritten.",
    saved: "Online, all changes sent",
    saved_detail: "",
    pending: { one: "1 change is waiting to be sent.", other: "{n} changes are waiting to be sent." },
    conflicts: { one: "1 change conflicts with a newer copy on the server.", other: "{n} changes conflict with newer copies on the server." },
    rejected: { one: "1 change was refused by the server.", other: "{n} changes were refused by the server." },
    old: { one: "The oldest change has waited for 1 day. Do not clear this browser's data before it is sent.", other: "The oldest change has waited for {n} days. Do not clear this browser's data before it is sent." },
  },
  ar: {
    offline: "غير متصل",
    offline_detail: "تُحفَظ التغييرات على هذا الجهاز وتُرسَل عند عودة الاتصال.",
    paused: "سجّل الدخول مجدداً لإرسال التغييرات",
    paused_detail: "طلب الخادم تسجيل دخول جديداً. التغييرات محفوظة على هذا الجهاز وستُرسَل بعد تسجيل الدخول.",
    unreachable: "تعذّر الوصول إلى الخادم",
    unreachable_detail: "يبدو الجهاز متصلاً، لكن الخادم لا يستجيب. التغييرات محفوظة وستُرسَل لاحقاً.",
    syncing: "جارٍ إرسال التغييرات…",
    syncing_detail: "يُرجى إبقاء هذه الصفحة مفتوحة حتى ينتهي الإرسال.",
    waiting: "متصل، وهناك تغييرات بانتظار الإرسال",
    waiting_detail: "ستُرسَل تلقائياً.",
    attention: "بعض التغييرات تحتاج إلى قرارك",
    attention_detail: "لم يقبلها الخادم، ولم يُستبدَل أي شيء.",
    saved: "متصل، وأُرسلت جميع التغييرات",
    saved_detail: "",
    pending: {
      zero: "لا توجد تغييرات بانتظار الإرسال.",
      one: "تغيير واحد بانتظار الإرسال.",
      two: "تغييران بانتظار الإرسال.",
      few: "{n} تغييرات بانتظار الإرسال.",
      many: "{n} تغييراً بانتظار الإرسال.",
      other: "{n} تغيير بانتظار الإرسال.",
    },
    conflicts: {
      zero: "لا توجد تعارضات.",
      one: "تغيير واحد يتعارض مع نسخة أحدث على الخادم.",
      two: "تغييران يتعارضان مع نسخة أحدث على الخادم.",
      few: "{n} تغييرات تتعارض مع نسخ أحدث على الخادم.",
      many: "{n} تغييراً تتعارض مع نسخ أحدث على الخادم.",
      other: "{n} تغيير تتعارض مع نسخ أحدث على الخادم.",
    },
    rejected: {
      zero: "لم يرفض الخادم أي تغيير.",
      one: "رفض الخادم تغييراً واحداً.",
      two: "رفض الخادم تغييرين.",
      few: "رفض الخادم {n} تغييرات.",
      many: "رفض الخادم {n} تغييراً.",
      other: "رفض الخادم {n} تغيير.",
    },
    old: {
      zero: "",
      one: "ينتظر أقدم تغيير منذ يوم واحد. لا تمسح بيانات هذا المتصفح قبل إرساله.",
      two: "ينتظر أقدم تغيير منذ يومين. لا تمسح بيانات هذا المتصفح قبل إرساله.",
      few: "ينتظر أقدم تغيير منذ {n} أيام. لا تمسح بيانات هذا المتصفح قبل إرساله.",
      many: "ينتظر أقدم تغيير منذ {n} يوماً. لا تمسح بيانات هذا المتصفح قبل إرساله.",
      other: "ينتظر أقدم تغيير منذ {n} يوم. لا تمسح بيانات هذا المتصفح قبل إرساله.",
    },
  },
};

const pickLang = (lang) => (LANGS.includes(lang) ? lang : "en");

/** Formats a whole number. Arabic uses Western digits (0-9) unless numerals is "arab". */
export function formatNumber(lang, n, { numerals = "latn" } = {}) {
  const locale = pickLang(lang) === "ar" ? `ar-u-nu-${numerals === "arab" ? "arab" : "latn"}` : "en";
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(n);
}

/**
 * The text for `key` in `lang`. For counted messages pass { n }.
 * Falls back to English, then to the key itself.
 */
export function t(lang, key, { n, numerals, messages = MESSAGES } = {}) {
  lang = pickLang(lang);
  let entry = messages[lang]?.[key] ?? messages.en[key];
  if (entry === undefined) return key;
  if (typeof entry === "object") {
    const form = new Intl.PluralRules(lang).select(n ?? 0);
    entry = entry[form] ?? entry.other;
  }
  return n === undefined ? entry : entry.replaceAll("{n}", formatNumber(lang, n, { numerals }));
}
