import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("service worker declares complete warm-offline policy and safe cache strategies", async () => {
  const source = await fs.readFile(path.join(root, "packages/client-ui/public/sw.js"), "utf8");
  assert.match(source, /reference-mod\.json/);
  assert.match(source, /wasm/i);
  assert.match(source, /networkFirst|network-first/i);
  assert.match(source, /cacheFirst|cache-first/i);
  assert.match(source, /skipWaiting/);
  assert.match(source, /clients\.claim/);
  assert.match(source, /cache\.addAll\(PRECACHE\)/);
  assert.match(source, /delete\(CACHE_NAME\)|CACHE_PREFIX/);
  assert.match(source, /SHELL_ROUTES/);
  assert.match(source, /index\.html/);
  assert.match(source, /navigationFirst|shellFallback/);
});

test("repository-root Vercel config owns SPA deep-link rewrites without shadowing assets", async () => {
  const rootConfig = JSON.parse(await fs.readFile(path.join(root, "vercel.json"), "utf8"));
  assert.equal(rootConfig.outputDirectory, "packages/client-ui/dist");
  assert.ok(rootConfig.rewrites?.some((rewrite) => rewrite.destination === "/index.html"));
  assert.match(rootConfig.rewrites.find((rewrite) => rewrite.destination === "/index.html").source, /assets/);
  await assert.rejects(fs.access(path.join(root, "packages/client-ui/vercel.json")), /ENOENT/);
});

test("client test suite includes local offline and performance contracts", async () => {
  const packageJson = JSON.parse(await fs.readFile(path.join(root, "packages/client-ui/package.json"), "utf8"));
  assert.match(packageJson.scripts.test, /modCache\.test\.ts/);
  assert.match(packageJson.scripts.test, /performanceBudget\.test\.ts/);
});
