#!/usr/bin/env node
// Writes the version manifest (file list + SHA-256 of each file) into a service worker.
// Zero dependencies. Run it after every change to the app's files.
//
//   node scripts/build-manifest.mjs example/offline.config.json          write
//   node scripts/build-manifest.mjs example/offline.config.json --check  fail if out of date
//
// The config (JSON):
//   { "worker": "sw.js",               the service worker file, relative to the config
//     "version": "auto",               "auto" = derived from the file hashes, or a fixed name
//     "shell": "/index.html",          page answered for navigations (optional)
//     "networkOnly": ["/api/"],        paths the worker never answers (optional)
//     "files": { "/index.html": "index.html", "/lib.js": "../src/lib.js" } }   URL path -> file
//
// In the worker, the manifest sits between two marker lines:
//   /* offline-first-kit manifest: start */
//   /* offline-first-kit manifest: end */

import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, relative, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validateManifest } from "../src/sw-cache.js";

export const START = "/* offline-first-kit manifest: start */";
export const END = "/* offline-first-kit manifest: end */";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Reads the config and the files; returns { manifest, workerPath }. */
export async function buildManifest(configPath) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const dir = dirname(resolve(configPath));
  if (typeof config.worker !== "string") throw new Error("config.worker is required");
  if (!config.files || typeof config.files !== "object") throw new Error("config.files is required");
  const files = {};
  for (const path of Object.keys(config.files).sort()) {
    files[path] = sha256(await readFile(resolve(dir, config.files[path])));
  }
  const version =
    !config.version || config.version === "auto"
      ? sha256(Object.entries(files).map(([p, h]) => `${p} ${h}\n`).join("")).slice(0, 12)
      : String(config.version);
  const manifest = { version, files };
  if (config.shell) manifest.shell = config.shell;
  if (config.networkOnly) manifest.networkOnly = config.networkOnly;
  validateManifest(manifest); // the same checks the service worker makes
  return { manifest, workerPath: resolve(dir, config.worker) };
}

/** The worker source with the manifest block replaced. Throws if the markers are missing. */
export function inject(source, manifest) {
  const a = source.indexOf(START);
  const b = source.indexOf(END);
  if (a === -1 || b === -1 || b < a) throw new Error(`The worker needs the two marker lines:\n${START}\n${END}`);
  const block = `${START}\nconst MANIFEST = ${JSON.stringify(manifest, null, 2)};\n`;
  return source.slice(0, a) + block + source.slice(b);
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const check = argv.includes("--check");
  const [configPath, ...rest] = argv.filter((a) => a !== "--check");
  if (!configPath || rest.length || configPath.startsWith("-")) {
    stderr.write("Usage: build-manifest <offline.config.json> [--check]\n");
    return 1;
  }
  try {
    const { manifest, workerPath } = await buildManifest(configPath);
    const source = await readFile(workerPath, "utf8");
    const next = inject(source, manifest);
    const shown = relative(process.cwd(), workerPath).replaceAll("\\", "/");
    if (check) {
      if (next !== source) {
        stderr.write(`Out of date: ${shown}. Run: node scripts/build-manifest.mjs ${configPath}\n`);
        return 1;
      }
      stdout.write(`Up to date: version ${manifest.version}, ${Object.keys(manifest.files).length} files.\n`);
      return 0;
    }
    const count = Object.keys(manifest.files).length;
    if (next === source) stdout.write(`Version ${manifest.version}: ${count} files; ${shown} was already up to date.\n`);
    else {
      await writeFile(workerPath, next);
      stdout.write(`Version ${manifest.version}: ${count} files written into ${shown}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
