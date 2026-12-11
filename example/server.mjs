#!/usr/bin/env node
// The example's local server: the point-of-sale page and a small fake shop API.
// For this computer only. Zero dependencies. Data lives in memory and is lost on restart.
//
// The API shows what a server needs for a safe outbox:
// - Idempotency-Key: a write that succeeded is remembered by its key; the same key again
//   gets the same answer (marked Idempotency-Replayed: true) instead of a second write.
//   The same key with a different body is refused with 422.
// - If-Match: a price change names the version it was based on; if the product changed
//   since, the answer is 412 with the current product, and nothing is overwritten.
// - Selling more than the stock is refused with 409 and the current stock.
//
// Only the names offline-first-kit.localhost and 127.0.0.1 on its port are accepted,
// which blocks DNS rebinding from websites.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
export const HOST_NAME = "offline-first-kit.localhost";
export const DEFAULT_PORT = 8094;
const MAX_BODY = 64 * 1024;
const MAX_KEYS = 10_000;

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
/** URL path -> file. Nothing else is served. */
function staticFile(path) {
  if (path === "/" || path === "/index.html") return join(HERE, "index.html");
  if (/^\/(app\.js|pos\.js|styles\.css|sw\.js)$/.test(path)) return join(HERE, path.slice(1));
  if (/^\/src\/[a-z0-9-]+\.js$/.test(path)) return join(ROOT, path.slice(1));
  return null;
}

export const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; worker-src 'self'; img-src 'self' data:; " +
  "manifest-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SECURITY = {
  "content-security-policy": POLICY,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
};

/** Made-up products and prices, in fils (1 Jordanian dinar = 1000 fils). */
export function sampleProducts() {
  return [
    { id: "p1", name: { ar: "قهوة عربية", en: "Arabic coffee" }, price: 1500, stock: 20, version: 1 },
    { id: "p2", name: { ar: "كعك بالسمسم", en: "Sesame ka'ak" }, price: 350, stock: 40, version: 1 },
    { id: "p3", name: { ar: "ماء 500 مل", en: "Water 500 ml" }, price: 250, stock: 100, version: 1 },
    { id: "p4", name: { ar: "شاي بالنعناع", en: "Mint tea" }, price: 750, stock: 30, version: 1 },
  ];
}

/** Reads `Idempotency-Key: "value"` (a Structured Field string). Returns null when missing or malformed. */
export function readKey(header) {
  const m = /^"((?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\["\\]){1,255})"$/.exec(String(header ?? "").trim());
  return m ? m[1].replace(/\\(["\\])/g, "$1") : null;
}

/** The shop: products, sales and remembered answers. Exported for tests. */
export function createShop() {
  const products = new Map(sampleProducts().map((p) => [p.id, p]));
  const sales = [];
  const answers = new Map(); // key -> { fingerprint, status, body }

  const json = (status, body, headers = {}) => ({ status, body, headers });

  function sell(input) {
    const items = input?.items;
    if (!Array.isArray(items) || !items.length || items.length > 50) return json(400, { error: "items" });
    const counts = new Map();
    for (const item of items) {
      if (!products.has(item?.id) || !Number.isInteger(item.qty) || item.qty < 1 || item.qty > 1000) return json(400, { error: "items" });
      counts.set(item.id, (counts.get(item.id) ?? 0) + item.qty);
    }
    const short = [...counts].filter(([id, qty]) => products.get(id).stock < qty).map(([id]) => ({ ...products.get(id) }));
    if (short.length) return json(409, { error: "stock", products: short });
    let total = 0;
    for (const [id, qty] of counts) {
      const p = products.get(id);
      p.stock -= qty; // stock is the server's to count; `version` covers what users edit (the price)
      total += p.price * qty;
    }
    const sale = { id: `S-${String(sales.length + 1).padStart(4, "0")}`, items: [...counts].map(([id, qty]) => ({ id, qty })), total };
    sales.push(sale);
    return json(201, sale);
  }

  function setPrice(id, ifMatch, input) {
    const p = products.get(id);
    if (!p) return json(404, { error: "not found" });
    const m = /^"(\d+)"$/.exec(String(ifMatch ?? "").trim());
    if (!m) return json(428, { error: "If-Match is required" });
    if (!Number.isInteger(input?.price) || input.price < 1 || input.price > 1_000_000_000) return json(400, { error: "price" });
    if (Number(m[1]) !== p.version) return json(412, { error: "version", product: { ...p } }, { etag: `"${p.version}"` });
    p.price = input.price;
    p.version += 1;
    return json(200, { ...p }, { etag: `"${p.version}"` });
  }

  /** Handles one API call. `raw` is the request body as text. */
  function handle(method, path, headers, raw) {
    if (method === "GET" && path === "/api/products") return json(200, [...products.values()].map((p) => ({ ...p })));
    if (method === "GET" && path === "/api/sales") return json(200, sales);
    const write = (method === "POST" && path === "/api/sales") || (method === "PUT" && /^\/api\/products\/[a-z0-9]+$/.test(path));
    if (!write) return json(404, { error: "not found" });
    const key = readKey(headers["idempotency-key"]);
    if (!key) return json(400, { error: "Idempotency-Key is required" });
    const fingerprint = createHash("sha256").update(`${method} ${path}\n${raw}`).digest("hex");
    const seen = answers.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint) return json(422, { error: "This Idempotency-Key was used for a different request" });
      return json(seen.status, seen.body, { ...seen.headers, "idempotency-replayed": "true" });
    }
    let input;
    try {
      input = JSON.parse(raw || "null");
    } catch {
      return json(400, { error: "JSON" });
    }
    const answer = method === "POST" ? sell(input) : setPrice(path.split("/").pop(), headers["if-match"], input);
    // Only successful writes are remembered: a refused write changed nothing.
    if (answer.status >= 200 && answer.status < 300) {
      if (answers.size >= MAX_KEYS) answers.delete(answers.keys().next().value);
      answers.set(key, { fingerprint, ...answer });
    }
    return answer;
  }

  return { handle, products, sales };
}

/** True when the Host header names this server: its own name or 127.0.0.1, on its port. */
export function allowedHost(host, port) {
  return host === `${HOST_NAME}:${port}` || host === `127.0.0.1:${port}`;
}

function readRaw(req) {
  return new Promise((done, fail) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk); // past the limit: keep reading, keep nothing
    });
    req.on("end", () => (size > MAX_BODY ? fail(Object.assign(new Error("too large"), { status: 413 })) : done(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", fail);
  });
}

export function createExampleServer({ shop = createShop() } = {}) {
  // Test switches for the demo page: pretend the server is unreachable, or lose the
  // answer to the next write after doing it (to show that the retry is not applied twice).
  const demo = { down: false, dropNextAnswer: false };
  const server = createServer(async (req, res) => {
    const port = req.socket.localPort;
    if (!allowedHost(req.headers.host, port)) {
      return res.writeHead(421, { "content-type": "text/plain; charset=utf-8" }).end(`Open http://${HOST_NAME}:${port}/\n`);
    }
    const path = req.url.split("?")[0];
    if (path.startsWith("/api/")) {
      let raw = "";
      try {
        raw = await readRaw(req);
      } catch (error) {
        return res.writeHead(error.status ?? 400, { "content-type": "application/json" }).end('{"error":"body"}');
      }
      if (req.method === "POST" && path === "/api/_demo") {
        // JSON only: a plain cross-site form cannot send application/json without a CORS preflight.
        if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
          return res.writeHead(415, { ...SECURITY, "content-type": "application/json; charset=utf-8" }).end('{"error":"content-type"}');
        }
        let input = null;
        try {
          input = JSON.parse(raw);
        } catch {
          /* ignored */
        }
        if (typeof input?.down === "boolean") demo.down = input.down;
        if (typeof input?.dropNextAnswer === "boolean") demo.dropNextAnswer = input.dropNextAnswer;
        return res.writeHead(200, { ...SECURITY, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(demo));
      }
      if (demo.down) return req.socket.destroy();
      const { status, body, headers } = shop.handle(req.method, path, req.headers, raw);
      if (demo.dropNextAnswer && req.method !== "GET") {
        demo.dropNextAnswer = false;
        return req.socket.destroy();
      }
      return res.writeHead(status, { ...SECURITY, ...headers, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
    }
    const file = staticFile(path);
    if ((req.method !== "GET" && req.method !== "HEAD") || !file) {
      return res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { ...SECURITY, "content-type": `${TYPES[extname(file)]}; charset=utf-8`, "cache-control": "no-cache" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    }
  });
  server.shop = shop;
  server.demo = demo;
  return server;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  createExampleServer()
    .on("error", (error) => {
      console.error(error.code === "EADDRINUSE" ? `Port ${port} is in use. Set the PORT variable to another number.` : error.message);
      process.exitCode = 1;
    })
    .listen(port, "127.0.0.1", () =>
      console.log(`Open http://${HOST_NAME}:${port}/\n(If your browser cannot open that name, use http://127.0.0.1:${port}/ - it keeps separate data.)`),
    );
}
