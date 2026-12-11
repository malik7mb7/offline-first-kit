// The point-of-sale example. Every sale and price change goes through the outbox:
// saved on this device first, then sent, so the shop keeps selling while offline.

import {
  createOutbox,
  openIdbStore,
  memoryStore,
  httpSender,
  webLock,
  tabChannel,
  startAutoSync,
  statusBar,
  registerApp,
  askPersistence,
  DIR,
} from "./src/index.js";
import { queuedView, saleWrite, priceWrite, joinList, cartStore } from "./pos.js";

const TEXT = {
  ar: {
    title: "نقطة بيع تعمل دون اتصال",
    products: "المنتجات",
    cart: "السلة",
    total: "المجموع",
    sell: "سجّل البيع",
    outbox: "بانتظار الإرسال",
    tools: "أدوات التجربة",
    down: "اجعل الخادم لا يستجيب",
    drop: "أضِع ردّ الكتابة التالية",
    toolsNote: "هذه الأدوات في خادم المثال فقط. لتجربة انقطاع حقيقي، أوقف الخادم أو افصل الشبكة.",
    footer: "مثال لـ offline-first-kit. المنتجات والأسعار وهمية.",
    updateReady: "يتوفر إصدار جديد من التطبيق.",
    updateNow: "حدّث الآن",
    stock: "المخزون",
    price: "السعر",
    changePrice: "غيّر السعر",
    save: "احفظ",
    remove: "أزل واحدة",
    empty: "السلة فارغة. اختر منتجاً لإضافته.",
    nothingQueued: "لا يوجد شيء بانتظار الإرسال.",
    saleOf: "بيع",
    priceOf: "سعر جديد لـ",
    state_pending: "بانتظار الإرسال",
    state_conflict: "تعارض",
    state_rejected: "مرفوض",
    attempts: "المحاولات",
    serverPrice: "السعر على الخادم الآن",
    yourPrice: "سعرك",
    shortStock: "المخزون لا يكفي",
    left: "المتبقي",
    keepServer: "أبقِ نسخة الخادم",
    useMine: "استخدم نسختي",
    discard: "احذف",
    sendAgain: "أرسل مجدداً",
    fromCache: "آخر قائمة محفوظة على هذا الجهاز؛ المخزون المعروض يطرح المبيعات التي لم تُرسل بعد.",
    noProducts: "لا توجد قائمة منتجات محفوظة بعد. اتصل بالخادم مرة واحدة على الأقل.",
    persistent: "التخزين دائم: لن يمسحه المتصفح عند امتلاء القرص.",
    bestEffort: "التخزين غير دائم: قد يمسحه المتصفح عند امتلاء القرص أو بعد مدة دون استخدام.",
    badPrice: "أدخل سعراً موجباً بالدينار، مثل 1.250",
    noIdb: "لا يتوفر IndexedDB هنا، فالتغييرات محفوظة في الذاكرة فقط وتضيع عند إغلاق الصفحة.",
    error: "حدث خطأ",
    state_paused: "متوقف حتى تسجيل الدخول",
    signedIn: "سجّلت الدخول، أرسل الآن",
    mayBeApplied: "ربما سجّلها الخادم من قبل؛ إرسالها مجدداً آمن لأنها تحمل المفتاح نفسه.",
    full: "قائمة الانتظار ممتلئة. أرسل ما فيها أو احذف بعضه قبل بيع جديد.",
    saveFailed: "لم يُحفظ البيع على هذا الجهاز، والسلة كما هي. جرّب مجدداً.",
    storageFull: "مساحة التخزين على هذا الجهاز ممتلئة، فلم يُحفظ البيع. السلة كما هي.",
  },
  en: {
    title: "Point of sale that works offline",
    products: "Products",
    cart: "Cart",
    total: "Total",
    sell: "Record sale",
    outbox: "Waiting to be sent",
    tools: "Test tools",
    down: "Make the server stop answering",
    drop: "Lose the answer to the next write",
    toolsNote: "These tools exist in the example server only. For a real outage, stop the server or disconnect the network.",
    footer: "An example for offline-first-kit. Products and prices are made up.",
    updateReady: "A new version of the app is ready.",
    updateNow: "Update now",
    stock: "Stock",
    price: "Price",
    changePrice: "Change price",
    save: "Save",
    remove: "Remove one",
    empty: "The cart is empty. Choose a product to add it.",
    nothingQueued: "Nothing is waiting to be sent.",
    saleOf: "Sale",
    priceOf: "New price for",
    state_pending: "waiting",
    state_conflict: "conflict",
    state_rejected: "refused",
    attempts: "attempts",
    serverPrice: "Price on the server now",
    yourPrice: "your price",
    shortStock: "Not enough stock",
    left: "left",
    keepServer: "Keep the server's copy",
    useMine: "Use mine",
    discard: "Discard",
    sendAgain: "Send again",
    fromCache: "The last list saved on this device; the stock shown subtracts sales not sent yet.",
    noProducts: "No product list is saved yet. Connect to the server at least once.",
    persistent: "Storage is persistent: the browser will not clear it when the disk is full.",
    bestEffort: "Storage is not persistent: the browser may clear it when the disk is full or after a while without use.",
    badPrice: "Enter a positive price in dinars, like 1.250",
    noIdb: "IndexedDB is not available here, so changes are kept in memory only and are lost when the page closes.",
    error: "Something went wrong",
    state_paused: "paused until you sign in",
    signedIn: "I signed in, send now",
    mayBeApplied: "The server may have recorded it already; sending it again is safe because it keeps the same key.",
    full: "The queue is full. Send or discard some writes before a new sale.",
    saveFailed: "The sale was not saved on this device, and the cart is unchanged. Try again.",
    storageFull: "Storage on this device is full, so the sale was not saved. The cart is unchanged.",
  },
};

let lang = localStorage.getItem("pos-lang") === "en" ? "en" : "ar";
const tr = (key) => TEXT[lang][key] ?? TEXT.en[key] ?? key;
const $ = (id) => document.getElementById(id);

/** Builds an element. Text is always set as text, never parsed as HTML. */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "on") for (const [type, fn] of Object.entries(v)) node.addEventListener(type, fn);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

const money = (fils) =>
  new Intl.NumberFormat(lang === "ar" ? "ar-JO-u-nu-latn" : "en-JO", { style: "currency", currency: "JOD", minimumFractionDigits: 3 }).format(fils / 1000);

/* ---------- storage, outbox, sync ---------- */

// The databases are opened now, so a failure (private mode, blocked, broken) falls back
// to memory here instead of failing at the first sale.
let store;
let dataStore;
let memoryOnly = false;
let persistent = null; // the browser's answer to askPersistence(), kept so the note can follow the language
try {
  [store, dataStore] = await Promise.all([openIdbStore("pos-outbox"), openIdbStore("pos-data")]);
} catch {
  store = memoryStore();
  dataStore = memoryStore();
  memoryOnly = true;
}

let sync = null;
const channel = tabChannel("pos-outbox");
const outbox = createOutbox({
  store,
  send: httpSender(),
  lock: webLock("pos-outbox"),
  // Tell other tabs, and show "sending" in this tab while a write is claimed.
  onChange: () => {
    channel.post({ type: "changed" });
    sync?.refresh().catch(() => {});
  },
});

let products = [];
let fromCache = false;
let entries = [];
const carts = cartStore(globalThis.sessionStorage);
const cart = carts.load();
const editing = new Set();

async function loadProducts() {
  try {
    const response = await fetch("/api/products", { headers: { accept: "application/json" }, cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    products = await response.json();
    fromCache = false;
    await dataStore.transaction((tx) => tx.put("products", products)).catch(() => {});
  } catch {
    products = (await dataStore.transaction((tx) => tx.get("products")).catch(() => null)) ?? products;
    fromCache = true;
  }
}

const view = () => queuedView(products, entries);

/* ---------- rendering ---------- */

function renderStatic() {
  document.documentElement.lang = lang;
  document.documentElement.dir = DIR[lang];
  document.title = tr("title");
  for (const node of document.querySelectorAll("[data-t]")) node.textContent = tr(node.dataset.t);
  $("lang").textContent = lang === "ar" ? "English" : "العربية";
  $("lang").setAttribute("lang", lang === "ar" ? "en" : "ar");
  $("storage").textContent = storageText();
}

function renderProducts() {
  const list = view();
  $("products-note").textContent = !products.length ? tr("noProducts") : fromCache ? tr("fromCache") : "";
  $("products").replaceChildren(
    ...list.map((p) => {
      const form = editing.has(p.id)
        ? el(
            "form",
            { class: "price-form", on: { submit: (e) => (e.preventDefault(), changePrice(p, e.target.price.value)) } },
            el("label", {}, `${tr("price")} `, el("input", { name: "price", inputmode: "decimal", dir: "ltr", value: (p.price / 1000).toFixed(3), size: "8", required: true })),
            el("button", { type: "submit" }, tr("save")),
          )
        : el("button", { type: "button", class: "ghost", on: { click: () => (editing.add(p.id), renderProducts()) } }, tr("changePrice"));
      return el(
        "li",
        { class: "card" },
        el("button", { type: "button", class: "add", disabled: p.stock - (cart.get(p.id) ?? 0) <= 0, on: { click: () => addToCart(p.id) } }, el("strong", {}, p.name[lang]), el("span", {}, money(p.price))),
        el("small", {}, `${tr("stock")}: ${p.stock}`),
        form,
      );
    }),
  );
}

function renderCart() {
  const byId = new Map(view().map((p) => [p.id, p]));
  let total = 0;
  const items = [...cart].map(([id, qty]) => {
    const p = byId.get(id) ?? { name: { ar: id, en: id }, price: 0 };
    total += p.price * qty;
    return el("li", {}, el("span", {}, `${p.name[lang]} × ${qty}`), el("span", {}, money(p.price * qty)), el("button", { type: "button", class: "ghost", on: { click: () => removeFromCart(id) } }, tr("remove")));
  });
  $("cart").replaceChildren(...(items.length ? items : [el("li", { class: "muted" }, tr("empty"))]));
  $("total").textContent = money(total);
  $("sell").disabled = !items.length;
}

function describe(e) {
  const names = new Map(products.map((p) => [p.id, p.name[lang]]));
  if (e.method === "POST") return `${tr("saleOf")}: ${joinList(lang, e.body.items.map((it) => `${names.get(it.id) ?? it.id} × ${it.qty}`))}`;
  return `${tr("priceOf")} ${names.get(e.url.split("/").pop()) ?? ""}: ${money(e.body.price)}`;
}

function renderOutbox() {
  $("outbox").replaceChildren(
    ...(entries.length
      ? entries.map((e) => {
          const actions = [];
          const notes = [];
          if (e.state === "conflict" && e.lastStatus === 412 && e.answer?.product) {
            notes.push(`${tr("serverPrice")}: ${money(e.answer.product.price)} (${tr("yourPrice")}: ${money(e.body.price)})`);
            actions.push(
              el("button", { type: "button", on: { click: () => decide(e.id, { action: "discard" }) } }, tr("keepServer")),
              el("button", { type: "button", on: { click: () => decide(e.id, { action: "retry", baseVersion: e.answer.product.version }) } }, tr("useMine")),
            );
          } else if (e.state === "paused") {
            actions.push(el("button", { type: "button", on: { click: () => resumeAll() } }, tr("signedIn")));
          } else if (e.state === "conflict" || e.state === "rejected") {
            if (e.answer?.error === "stock") notes.push(`${tr("shortStock")}: ${joinList(lang, e.answer.products.map((p) => `${p.name[lang]} (${tr("left")}: ${p.stock})`))}`);
            actions.push(
              el("button", { type: "button", on: { click: () => decide(e.id, { action: "discard" }) } }, tr("discard")),
              el("button", { type: "button", on: { click: () => decide(e.id, { action: "retry" }) } }, tr("sendAgain")),
            );
          }
          return el(
            "li",
            { class: `entry ${e.state}` },
            el("span", {}, describe(e)),
            el("small", {}, `${tr(`state_${e.state}`)} · ${tr("attempts")}: ${e.attempts}${e.lastStatus ? ` · HTTP ${e.lastStatus}` : ""}`),
            ...(e.maybeApplied && e.state !== "pending" ? [tr("mayBeApplied")] : []).concat(notes).map((n) => el("small", { class: "note" }, n)),
            actions.length ? el("div", { class: "actions" }, ...actions) : null,
          );
        })
      : [el("li", { class: "muted" }, tr("nothingQueued"))]),
  );
}

function renderAll() {
  renderStatic();
  renderProducts();
  renderCart();
  renderOutbox();
}

/* ---------- actions ---------- */

function addToCart(id) {
  cart.set(id, (cart.get(id) ?? 0) + 1);
  carts.save(cart);
  renderProducts();
  renderCart();
}

function removeFromCart(id) {
  const qty = (cart.get(id) ?? 0) - 1;
  qty > 0 ? cart.set(id, qty) : cart.delete(id);
  carts.save(cart);
  renderProducts();
  renderCart();
}

let asked = false;
const storageText = () => (!asked || persistent === null ? "" : memoryOnly ? tr("noIdb") : persistent ? tr("persistent") : tr("bestEffort"));
async function rememberStorage() {
  if (asked) return;
  asked = true;
  persistent = await askPersistence();
  renderStatic();
}

function showError(text) {
  $("sell-error").textContent = text;
  $("sell-error").hidden = !text;
}

let selling = false;
async function sell() {
  if (!cart.size || selling) return;
  selling = true;
  $("sell").disabled = true;
  try {
    // Saved first; the cart is cleared only after the sale is safely in the outbox.
    await sync.add(saleWrite(cart));
    cart.clear();
    carts.save(cart);
    showError("");
    rememberStorage();
  } catch (error) {
    const full = error?.code === "full";
    const quota = error?.name === "QuotaExceededError" || error?.inner?.name === "QuotaExceededError";
    showError(full ? tr("full") : quota ? tr("storageFull") : tr("saveFailed"));
  } finally {
    selling = false;
    renderProducts();
    renderCart();
  }
}

async function changePrice(p, text) {
  const value = Number(String(text).replace(",", ".").trim());
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) return alert(tr("badPrice"));
  editing.delete(p.id);
  // baseVersion: the version this change is based on (see pos.js). If someone else
  // changed the price meanwhile, the server answers 412 and nothing is overwritten.
  try {
    await sync.add(priceWrite(products, await outbox.list(), p.id, Math.round(value * 1000)));
  } catch (error) {
    alert(`${tr("error")}: ${error.message}`);
  }
}

async function decide(id, choice) {
  try {
    await outbox.resolve(id, choice);
  } catch (error) {
    alert(`${tr("error")}: ${error.message}`);
  }
  sync.kick().catch(() => {});
}

async function resumeAll() {
  await outbox.resume().catch(() => 0);
  sync.kick().catch(() => {});
}

async function demo(body) {
  try {
    await fetch("/api/_demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    /* the server is off */
  }
}

/* ---------- start ---------- */

const bar = statusBar($("status"), { lang });
let lastTotal = -1;
sync = startAutoSync({
  outbox,
  channel,
  syncTag: "pos-outbox",
  // Calls never overlap (startAutoSync waits for each one), so the page is drawn in order.
  onUpdate: async (snapshot) => {
    bar.update(snapshot);
    entries = await outbox.list();
    if (snapshot.sending === 0 && snapshot.total !== lastTotal) {
      lastTotal = snapshot.total;
      await loadProducts();
    }
    renderProducts();
    renderCart();
    renderOutbox();
  },
});

$("lang").addEventListener("click", () => {
  lang = lang === "ar" ? "en" : "ar";
  localStorage.setItem("pos-lang", lang);
  bar.setLang(lang);
  renderAll();
});
$("sell").addEventListener("click", sell);
$("down").addEventListener("change", (e) => demo({ down: e.target.checked }).then(() => sync.kick()).catch(() => {}));
$("drop").addEventListener("click", () => demo({ dropNextAnswer: true }));

// "Update now" reloads every tab of the app. Each tab keeps its cart in sessionStorage
// and every sale is already in the outbox, so nothing typed is lost.
registerApp("/sw.js", {
  onUpdateReady: (apply) => {
    $("update").hidden = false;
    $("apply").onclick = apply;
  },
}).catch(() => {});

$("boot").hidden = true;
await loadProducts();
renderAll();
