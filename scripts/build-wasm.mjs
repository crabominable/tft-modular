/**
 * Rebuild the browser WASM package from the pinned Cargo.lock dependency graph.
 *
 * This intentionally keeps generated files in the client source tree because
 * Vite imports them as local, offline assets. Run from any working directory:
 *   pnpm build:wasm
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const crateDir = path.join(root, "crates", "engine-wasm");
const outputDir = path.join(root, "packages", "client-ui", "src", "wasm-pkg");
const wasmPack = process.env.WASM_PACK_BIN || (process.platform === "win32" ? "wasm-pack.exe" : "wasm-pack");
const expectedWasmPackVersion = process.env.WASM_PACK_VERSION || "0.13.1";
const rustup = process.env.RUSTUP_BIN || (process.platform === "win32" ? "rustup.exe" : "rustup");
const wasmTarget = "wasm32-unknown-unknown";

const installedTargets = spawnSync(rustup, ["target", "list", "--installed"], {
  cwd: root,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (installedTargets.error || installedTargets.status !== 0) {
  const detail = installedTargets.error?.code === "ENOENT"
    ? `${rustup} was not found`
    : installedTargets.error?.message || `${rustup} exited with status ${installedTargets.status ?? 1}`;
  console.error(`build:wasm failed: could not inspect Rust targets: ${detail}.`);
  process.exitCode = 1;
  process.exit();
}
if (!(installedTargets.stdout ?? "").split(/\r?\n/).includes(wasmTarget)) {
  console.log(`Rust target ${wasmTarget} is missing; installing it for the active toolchain`);
  const addTarget = spawnSync(rustup, ["target", "add", wasmTarget], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, CARGO_TERM_COLOR: "always" },
  });
  if (addTarget.error || addTarget.status !== 0) {
    const detail = addTarget.error?.message || `${rustup} exited with status ${addTarget.status ?? 1}`;
    console.error(`build:wasm failed: could not install Rust target ${wasmTarget}: ${detail}.`);
    process.exitCode = addTarget.status || 1;
    process.exit();
  }
}

const versionResult = spawnSync(wasmPack, ["--version"], {
  cwd: root,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (versionResult.error) {
  if (versionResult.error.code === "ENOENT") {
    console.error(
      `build:wasm failed: ${wasmPack} was not found. Install wasm-pack ${expectedWasmPackVersion} or set WASM_PACK_BIN.`,
    );
  } else {
    console.error(`build:wasm failed to start: ${versionResult.error.message}`);
  }
  process.exitCode = 1;
  process.exit();
}
const actualWasmPackVersion = `${versionResult.stdout}${versionResult.stderr}`.match(/wasm-pack\s+(\S+)/)?.[1];
if (actualWasmPackVersion !== expectedWasmPackVersion) {
  console.error(
    `build:wasm requires wasm-pack ${expectedWasmPackVersion}; found ${actualWasmPackVersion ?? "unknown"}.`,
  );
  process.exitCode = 1;
  process.exit();
}

const result = spawnSync(
  wasmPack,
  [
    "build",
    "--release",
    "--target",
    "web",
    "--out-dir",
    path.relative(crateDir, outputDir),
    crateDir,
    "--locked",
  ],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, CARGO_TERM_COLOR: "always" },
  },
);

if (result.error) {
  if (result.error.code === "ENOENT") {
    console.error(
      `build:wasm failed: ${wasmPack} was not found. Install wasm-pack ${expectedWasmPackVersion} or set WASM_PACK_BIN.`,
    );
  } else {
    console.error(`build:wasm failed to start: ${result.error.message}`);
  }
  process.exitCode = 1;
} else if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
} else {
  const required = [
      "engine_wasm.js",
      "engine_wasm_bg.wasm",
      "engine_wasm.d.ts",
      "engine_wasm_bg.wasm.d.ts",
      "package.json",
    ];
  const missing = required.filter((name) => !fs.existsSync(path.join(outputDir, name)));
  if (missing.length > 0) {
    console.error(`build:wasm failed: generated package is missing ${missing.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log(`WASM package rebuilt in ${path.relative(root, outputDir).split(path.sep).join("/")}`);
  }
}
