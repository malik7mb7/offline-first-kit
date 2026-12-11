// Checks on the example page that do not need a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const html = read("example/index.html");
const app = read("example/app.js");
const body = (name) => {
  const start = app.indexOf(`function ${name}(`);
  return app.slice(start, app.indexOf("\n}\n", start));
};

test("the update notice is a live region, so screen readers say when it appears", () => {
  assert.match(html, /<div id="update" class="notice" role="status" hidden>/);
});

test("the storage note follows the language button", () => {
  // The answer is kept, and the text is written in renderStatic(), which runs on every language change.
  assert.match(body("renderStatic"), /\$\("storage"\)\.textContent = storageText\(\)/);
  assert.doesNotMatch(body("rememberStorage"), /textContent/);
});
