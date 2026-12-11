// The point-of-sale rules that do not touch the page, so Node tests can check them.

const SALES = "/api/sales";
const productUrl = (id) => `/api/products/${id}`;
const counts = (e) => e.state !== "conflict" && e.state !== "rejected";

/** Products as this device sees them: the server's list, minus queued sales, with queued prices. */
export function queuedView(products, entries) {
  const qty = new Map();
  const price = new Map();
  for (const e of entries) {
    if (!counts(e)) continue;
    if (e.method === "POST" && e.url === SALES) for (const it of e.body.items) qty.set(it.id, (qty.get(it.id) ?? 0) + it.qty);
    if (e.method === "PUT") price.set(e.url.split("/").pop(), e.body.price);
  }
  return products.map((p) => ({ ...p, stock: p.stock - (qty.get(p.id) ?? 0), price: price.get(p.id) ?? p.price }));
}

/**
 * The write for a sale. Each sale is its own group: sales do not depend on each other,
 * so one refused sale must not hold back the rest.
 */
export function saleWrite(cart, id = globalThis.crypto.randomUUID()) {
  const items = [...cart].map(([pid, qty]) => ({ id: pid, qty }));
  return { method: "POST", url: SALES, body: { items }, group: `sale:${id}` };
}

/**
 * The write for a price change. Its If-Match version is the version the change is based
 * on: the server's copy, or, when an earlier change to this product is still queued, the
 * version that change will produce. (The example server counts versions up by one per
 * change.) So two edits made offline follow each other instead of conflicting.
 */
export function priceWrite(products, entries, id, price) {
  const queued = entries.filter((e) => e.method === "PUT" && e.url === productUrl(id) && counts(e));
  const server = products.find((p) => p.id === id)?.version;
  const baseVersion = queued.length ? Number(queued.at(-1).baseVersion) + 1 : server;
  return { method: "PUT", url: productUrl(id), body: { price }, baseVersion };
}

/** Joins names for a sentence: Arabic comma in Arabic, a comma in English. */
export const joinList = (lang, parts) => parts.join(lang === "ar" ? "، " : ", ");

/** The cart of this tab survives a reload (for example after "Update now"). */
export function cartStore(storage, key = "pos-cart") {
  return {
    load() {
      try {
        const list = JSON.parse(storage?.getItem(key) ?? "[]");
        return new Map(list.filter(([id, qty]) => typeof id === "string" && Number.isInteger(qty) && qty > 0));
      } catch {
        return new Map();
      }
    },
    save(cart) {
      try {
        storage?.setItem(key, JSON.stringify([...cart]));
      } catch {
        /* storage full or blocked: the cart stays in memory */
      }
    },
  };
}
