// Runs the point-of-sale example in a real headless Chromium (Playwright) and checks what
// the Node tests can only fake: the service worker, the offline load, the outbox replay
// after the connection returns, and "Update now".
//
// Not part of `npm test` (it needs a browser). In CI:
//   npm install --no-save --no-package-lock playwright@1.65.1
//   npx playwright install --with-deps chromium
//   node scripts/browser-check.mjs
//
// It copies the example to a temporary folder (so it can publish a "new version" of the
// worker) and serves it on 127.0.0.1 with a random free port. Nothing else is contacted.

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function step(name, run) {
  process.stdout.write(`- ${name} ... `);
  await run();
  process.stdout.write("ok\n");
}

async function main() {
  const { chromium } = await import("playwright");
  const dir = await mkdtemp(join(tmpdir(), "ofk-browser-"));
  let server;
  let browser;
  try {
    await cp(join(ROOT, "example"), join(dir, "example"), { recursive: true });
    await cp(join(ROOT, "src"), join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "package.json"), '{ "type": "module" }\n');
    const { createExampleServer } = await import(pathToFileURL(join(dir, "example", "server.mjs")).href);
    server = createExampleServer();
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    browser = await chromium.launch();
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (error) => problems.push(String(error)));

    await step("first visit: the worker installs and takes over after a reload", async () => {
      await page.goto(`${origin}/`);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await page.locator("#products li").first().waitFor();
      assert.equal(await page.locator("#products li").count(), 4);
    });

    await step("offline: the page loads from the cache, with the saved products", async () => {
      await context.setOffline(true);
      await page.reload();
      await page.locator("#products li").first().waitFor();
      assert.equal(await page.locator("#products li").count(), 4);
      assert.equal(await page.locator("#boot").isHidden(), true, "the app started");
    });

    await step("offline: a sale is queued and the cart is cleared only after it is saved", async () => {
      await page.locator("#products li button.add").first().click();
      await page.locator("#sell").click();
      await page.locator("#outbox li.entry").first().waitFor();
      assert.equal(await page.locator("#outbox li.entry").count(), 1);
      assert.equal(server.shop.sales.length, 0);
    });

    await step("back online: the queued sale is sent once", async () => {
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForFunction(() => document.querySelectorAll("#outbox li.entry").length === 0, null, { timeout: 15_000 });
      assert.equal(server.shop.sales.length, 1);
    });

    await step('"Update now": a new worker waits, the page reloads, the cart is kept', async () => {
      await page.locator("#products li button.add").nth(1).click();
      await page.evaluate(() => (window.__beforeUpdate = true));
      const sw = join(dir, "example", "sw.js");
      await writeFile(sw, `${await readFile(sw, "utf8")}\n// a new version for the browser check\n`);
      await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
      await page.locator("#update").waitFor({ state: "visible", timeout: 15_000 });
      await Promise.all([page.waitForEvent("load", { timeout: 15_000 }), page.locator("#apply").click()]);
      assert.equal(await page.evaluate(() => window.__beforeUpdate ?? false), false, "the page was reloaded");
      await page.locator("#cart li:not(.muted)").first().waitFor();
      assert.equal(await page.locator("#cart li:not(.muted)").count(), 1, "the cart came back");
    });

    assert.deepEqual(problems, [], "no errors on the page");
    console.log("Browser check passed.");
  } finally {
    await browser?.close();
    server?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
