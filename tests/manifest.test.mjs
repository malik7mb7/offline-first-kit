import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { buildManifest, inject, main, START, END } from "../scripts/build-manifest.mjs";
import { validateManifest } from "../src/sw-cache.js";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const out = () => {
  let text = "";
  return { write: (t) => (text += t), get text() { return text; } };
};

async function project() {
  const dir = await mkdtemp(join(tmpdir(), "ofk-"));
  await mkdir(join(dir, "app"));
  await mkdir(join(dir, "lib"));
  await writeFile(join(dir, "app", "index.html"), "<p>hi</p>");
  await writeFile(join(dir, "lib", "x.js"), "export const x = 1;\n");
  await writeFile(join(dir, "app", "sw.js"), `import "./x.js";\n${START}\nconst MANIFEST = {};\n${END}\nuse(MANIFEST);\n`);
  const config = join(dir, "app", "offline.config.json");
  await writeFile(config, JSON.stringify({ worker: "sw.js", shell: "/index.html", networkOnly: ["/api/"], files: { "/index.html": "index.html", "/lib/x.js": "../lib/x.js" } }));
  return { dir, config };
}

test("builds a valid manifest whose version follows the content", async () => {
  const { dir, config } = await project();
  try {
    const { manifest } = await buildManifest(config);
    validateManifest(manifest);
    assert.deepEqual(manifest.files, { "/index.html": sha("<p>hi</p>"), "/lib/x.js": sha("export const x = 1;\n") });
    assert.match(manifest.version, /^[0-9a-f]{12}$/);
    assert.equal(manifest.shell, "/index.html");
    const before = manifest.version;
    await writeFile(join(dir, "lib", "x.js"), "export const x = 2;\n");
    assert.notEqual((await buildManifest(config)).manifest.version, before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writes the manifest between the markers; --check tells when it is stale", async () => {
  const { dir, config } = await project();
  try {
    const stdout = out();
    const stderr = out();
    assert.equal(await main([config, "--check"], { stdout, stderr }), 1);
    assert.match(stderr.text, /Out of date/);
    assert.equal(await main([config], { stdout, stderr }), 0);
    assert.match(stdout.text, /^Version [0-9a-f]{12}: 2 files written into /);
    const sw = await readFile(join(dir, "app", "sw.js"), "utf8");
    assert.ok(sw.startsWith('import "./x.js";\n'));
    assert.ok(sw.endsWith(`${END}\nuse(MANIFEST);\n`));
    assert.equal(await main([config, "--check"], { stdout, stderr }), 0);
    assert.match(stdout.text, /Up to date: version [0-9a-f]{12}, 2 files\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a fixed version name is kept", async () => {
  const { dir, config } = await project();
  try {
    const c = JSON.parse(await readFile(config, "utf8"));
    await writeFile(config, JSON.stringify({ ...c, version: "2026.12.1" }));
    assert.equal((await buildManifest(config)).manifest.version, "2026.12.1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("errors are clear", async () => {
  assert.throws(() => inject("no markers", {}), /marker lines/);
  const stderr = out();
  assert.equal(await main([], { stdout: out(), stderr }), 1);
  assert.match(stderr.text, /Usage/);
  assert.equal(await main(["missing.json"], { stdout: out(), stderr }), 1);
  const { dir, config } = await project();
  try {
    await writeFile(config, JSON.stringify({ files: {} }));
    const e = out();
    assert.equal(await main([config], { stdout: out(), stderr: e }), 1);
    assert.match(e.text, /config.worker is required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the example's service worker manifest is current", async () => {
  const stdout = out();
  const stderr = out();
  const code = await main(["example/offline.config.json", "--check"], { stdout, stderr });
  assert.equal(code, 0, stderr.text);
});

test("the example precaches every module the page imports", async () => {
  const config = JSON.parse(await readFile("example/offline.config.json", "utf8"));
  const index = await readFile("src/index.js", "utf8");
  for (const [, file] of index.matchAll(/from "\.\/([a-z-]+\.js)"/g)) assert.ok(`/src/${file}` in config.files, file);
  assert.ok("/src/index.js" in config.files);
  assert.ok("/app.js" in config.files);
});

test("writing again says the worker was already up to date", async () => {
  const { dir, config } = await project();
  try {
    await main([config], { stdout: out(), stderr: out() });
    const stdout = out();
    assert.equal(await main([config], { stdout, stderr: out() }), 0);
    assert.match(stdout.text, /2 files; .*sw\.js was already up to date\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a config the service worker would refuse fails at build time", async () => {
  const { dir, config } = await project();
  try {
    const bad = JSON.parse(await readFile(config, "utf8"));
    bad.shell = "/missing.html";
    await writeFile(config, JSON.stringify(bad));
    await assert.rejects(buildManifest(config), TypeError);
    bad.shell = "/index.html";
    bad.networkOnly = ["api"];
    await writeFile(config, JSON.stringify(bad));
    await assert.rejects(buildManifest(config), TypeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
