/**
 * Vercel's repository-root build entrypoint.
 *
 * The generated WASM package and reference bundle are rebuilt before Vite so
 * a deployment cannot accidentally publish stale local artifacts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "../..");
const node = process.execPath;
const packageManager = process.platform === "win32" ? "corepack.cmd" : "corepack";
const packageManagerArgs = ["pnpm"];
const wasmPack = process.platform === "win32" ? "wasm-pack.exe" : "wasm-pack";
const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";
const wasmPackVersion = process.env.WASM_PACK_VERSION || "0.13.1";
const expectedPnpmVersion = "9.15.0";

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32" && command.endsWith(".cmd"),
    env: { ...process.env, ...extraEnv, CARGO_TERM_COLOR: "always" },
  });
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status ?? 1}`);
}

function commandWorks(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "ignore" });
  return !result.error && result.status === 0;
}

function writeProductionMetadata() {
  const rawHost = process.env.PUBLIC_SITE_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (!rawHost) {
    console.log("SEO metadata: no production host supplied; leaving sitemap empty for local/preview builds");
    return;
  }
  const siteUrl = new URL(rawHost.startsWith("http") ? rawHost : `https://${rawHost}`);
  siteUrl.hash = "";
  siteUrl.search = "";
  const origin = siteUrl.origin;
  const outputDir = path.join(root, "packages", "client-ui", "dist");
  const indexPath = path.join(outputDir, "index.html");
  if (fs.existsSync(indexPath)) {
    const indexHtml = fs.readFileSync(indexPath, "utf8");
    const canonical = `${origin}/`;
    fs.writeFileSync(
      indexPath,
      indexHtml.replace('<link rel="canonical" href="/" />', `<link rel="canonical" href="${canonical}" />`),
    );
  }
  fs.writeFileSync(
    path.join(outputDir, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>\n`,
  );
  fs.writeFileSync(
    path.join(outputDir, "robots.txt"),
    `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`,
  );
  console.log(`SEO metadata generated for ${origin}`);
}

let wasmPackBin = process.env.WASM_PACK_BIN || wasmPack;
if (!commandWorks(wasmPackBin, ["--version"])) {
  if (!commandWorks(cargo, ["--version"])) {
    throw new Error("Vercel build requires cargo to install the pinned wasm-pack tool");
  }
  console.log(`wasm-pack not found; installing wasm-pack ${wasmPackVersion}`);
  run(cargo, [
    "install",
    "wasm-pack",
    "--version",
    wasmPackVersion,
    "--locked",
  ]);
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
  const installed = path.join(cargoHome, "bin", wasmPack);
  if (fs.existsSync(installed)) wasmPackBin = installed;
}

const pnpmVersion = spawnSync(packageManager, [...packageManagerArgs, "--version"], {
  cwd: root,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  shell: process.platform === "win32" && packageManager.endsWith(".cmd"),
});
if (pnpmVersion.error || pnpmVersion.status !== 0 || (pnpmVersion.stdout ?? "").trim() !== expectedPnpmVersion) {
  throw new Error(
    `Vercel build requires pnpm ${expectedPnpmVersion}; found ${pnpmVersion.stdout?.trim() || "unavailable"}`,
  );
}

run(node, [path.join(root, "scripts", "build-wasm.mjs")], {
  WASM_PACK_BIN: wasmPackBin,
  WASM_PACK_VERSION: wasmPackVersion,
});
run(node, [path.join(root, "packages", "plugin-loader", "scripts", "generate-validators.mjs")]);
run(node, ["--experimental-strip-types", path.join(root, "tools", "bundle-mod.mjs"), "--public"]);
run(packageManager, [...packageManagerArgs, "--filter", "client-ui", "build"]);
writeProductionMetadata();
