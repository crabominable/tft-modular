/** Build the static data-only bundle consumed by client-ui. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPackFromDirectory, validatePluginBundle, publicBundleRejectionReason } from "../packages/plugin-loader/src/index.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRoot = path.resolve(__dirname, "..");
export const DEFAULT_OUTPUT = path.join(defaultRoot, "packages", "client-ui", "public", "reference-mod.json");
export const DEFAULT_REPORT = path.join(defaultRoot, "packages", "client-ui", "public", "reference-mod.integrity.json");
export const INTEGRITY_SCHEMA_VERSION = 1;
const encoder = new TextEncoder();

function compareUtf8(a, b) {
  const aBytes = encoder.encode(a), bBytes = encoder.encode(b);
  const length = Math.min(aBytes.length, bBytes.length);
  for (let index = 0; index < length; index += 1) if (aBytes[index] !== bBytes[index]) return aBytes[index] - bBytes[index];
  return aBytes.length - bBytes.length;
}
function sha256(bytes) { return crypto.createHash("sha256").update(bytes).digest("hex"); }
function relativePath(root, target) { return path.relative(root, target).split(path.sep).join("/"); }
function isSemanticPackFile(filePath) { return filePath === "manifest.json" || /^(?:units|traits|abilities)\/[^/]+\.json$/.test(filePath); }
function isStaticBundleDocumentation(filePath) { return filePath === "README.md" || filePath === "provenance.json"; }

/** Distribution sidecar (metadata only): allowed in the pack, never shipped as gameplay. */
function isDistributionSidecar(filePath) { return filePath === "distribution.json"; }

function isLocalAssetFile(filePath) { return filePath.startsWith("assets/"); }

/**
 * A public bundle must never silently promote an explicitly unverified
 * provenance record. The sidecar remains optional for legacy/local packs, but
 * when provenance.json is present its top-level and per-record review states
 * are part of the distribution claim and must agree with the L3 gate.
 */
export function assertPublicProvenanceEligible(files, packId, distribution) {
  if (distribution?.policy !== "official") return;
  const raw = files.get("provenance.json");
  if (!raw) return;
  let provenance;
  try {
    provenance = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch (error) {
    throw new Error(`InvalidProvenance: pack '${packId}' provenance.json is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const approved = "APPROVED_L3_DEFAULT";
  if (provenance?.reviewStatus !== approved) {
    throw new Error(`ProvenanceNotDistributable: pack '${packId}' declares official distribution but provenance reviewStatus is not ${approved}`);
  }
  const records = Array.isArray(provenance.records) ? provenance.records : [];
  const rejected = records.filter((record) => record?.reviewStatus !== approved);
  if (rejected.length > 0) {
    throw new Error(`ProvenanceNotDistributable: pack '${packId}' has ${rejected.length} provenance record(s) without ${approved}`);
  }
}

export function assertStaticBundleDistributable(files) {
  const rejected = [...files.keys()].filter((filePath) => !isSemanticPackFile(filePath) && !isStaticBundleDocumentation(filePath) && !isDistributionSidecar(filePath) && !isLocalAssetFile(filePath));
  if (rejected.length > 0) throw new Error(`BundleFileRejected: static JSON bundle only preserves manifest.json, definition JSON files, README.md, provenance.json, distribution.json and pinned asset metadata; rejected ${rejected.join(", ")}`);
}

function createIntegrityReport({ root, modDir, outPath, bundleBytes, pack, modHash, contentHash, files, distribution }) {
  const fileEntries = [...files.entries()].sort(([a], [b]) => compareUtf8(a, b)).map(([filePath, data]) => ({ path: filePath, bytes: data.byteLength, sha256: sha256(data) }));
  const assetEntries = fileEntries.filter((entry) => entry.path.startsWith("assets/"));
  const pinnedArt = (pack.units ?? []).filter((unit) => unit?.art).map((unit) => ({ unitId: unit.id, ...unit.art }));
  const pinnedSprites = (pack.units ?? []).filter((unit) => unit?.sprite).map((unit) => ({ unitId: unit.id, ...unit.sprite }));
  const assetDistribution = pinnedSprites.length > 0
    ? "static JSON carries pinned metadata; reference sprites are published as same-origin assets; distribute the ZIP for other asset bytes"
    : assetEntries.length > 0 ? "static JSON carries pinned art metadata only; distribute the ZIP for asset bytes" : "no local assets; procedural fallback applies";
  const report = { schemaVersion: INTEGRITY_SCHEMA_VERSION, source: relativePath(root, modDir), output: relativePath(root, outPath), mod: { id: pack.manifest.id, version: pack.manifest.version }, bundle: { bytes: bundleBytes.byteLength, sha256: sha256(bundleBytes), modHash, contentHash }, files: fileEntries, assets: { count: assetEntries.length, files: assetEntries, pinned: pinnedArt, distribution: assetDistribution } };
  if (pinnedSprites.length > 0) report.assets.pinnedSprites = pinnedSprites;
  // Recorded only for packs that declare a sidecar, so legacy reports stay byte-identical.
  if (distribution?.declared) report.distribution = { policy: distribution.policy, declared: true, eligibleForPublicBundle: publicBundleRejectionReason(pack.manifest.id, distribution) === null };
  return report;
}

export async function createBundleArtifacts({ root = defaultRoot, modDir, outPath, publicDistribution = false }) {
  const result = await loadPackFromDirectory(modDir);
  if (!result.ok) throw new Error(result.error);
  assertStaticBundleDistributable(result.files);
  const distribution = result.distribution ?? { policy: "local-only", declared: false };
  const rejection = publicBundleRejectionReason(result.pack.manifest.id, distribution);
  // An explicitly declared ineligible policy always fails; undeclared packs
  // only fail in --public (L3 default bundle) mode until sidecars land.
  if (rejection && (publicDistribution || distribution.declared)) throw new Error(rejection);
  if (publicDistribution) assertPublicProvenanceEligible(result.files, result.pack.manifest.id, distribution);
  const validation = await validatePluginBundle({ ...result.pack, modHash: result.modHash }, { expectedHash: result.modHash });
  if (!validation.ok) throw new Error(`GeneratedBundleInvalid: ${validation.errors.join("; ")}`);
  const bundleText = `${JSON.stringify(validation.value, null, 2)}\n`;
  const bundleBytes = Buffer.from(bundleText, "utf8");
  const report = createIntegrityReport({ root, modDir, outPath, bundleBytes, pack: validation.value, modHash: validation.modHash, contentHash: result.contentHash, files: result.files, distribution });
  return { bundleText, reportText: `${JSON.stringify(report, null, 2)}\n`, report };
}

function parseArgs(argv, root = defaultRoot) {
  let modName = "reference-mod", modDir, output = DEFAULT_OUTPUT, report = DEFAULT_REPORT, check = false, publicDistribution = false, positionalSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") check = true;
    else if (arg === "--public") publicDistribution = true;
    else if (arg === "--mod-dir") modDir = path.resolve(argv[++index] ?? "");
    else if (arg === "--output") output = path.resolve(argv[++index] ?? "");
    else if (arg === "--report") report = path.resolve(argv[++index] ?? "");
    else if (arg === "--help" || arg === "-h") { console.log("Usage: node --experimental-strip-types tools/bundle-mod.mjs [mod-name] [--check] [--public] [--mod-dir path] [--output path] [--report path]\n  --public  enforce the L3 default-bundle gate: only packs declaring an eligible distribution policy (official) are bundled"); return null; }
    else if (arg?.startsWith("--")) throw new Error(`Unknown option: ${arg}`);
    else if (!positionalSeen) { modName = arg; positionalSeen = true; }
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  return { root, modName, modDir: modDir ?? path.join(root, "mods", modName), output, report, check, publicDistribution };
}
function readIfExists(filePath) { try { return fs.readFileSync(filePath); } catch (error) { if (error?.code === "ENOENT") return null; throw error; } }

/** Commit bundle and integrity report as a rollback-safe pair. */
export async function atomicWriteArtifacts(outputPath, bundleBytes, reportPath, reportBytes) {
  const output = path.resolve(outputPath), report = path.resolve(reportPath);
  const token = `${process.pid}-${Date.now()}`;
  const bundleStage = `${output}.staging-${token}`;
  const reportStage = `${report}.staging-${token}`;
  const bundleBackup = `${output}.backup-${token}`;
  const reportBackup = `${report}.backup-${token}`;
  let bundleBackedUp = false, reportBackedUp = false, bundleCommitted = false, reportCommitted = false;
  await fs.promises.mkdir(path.dirname(output), { recursive: true });
  await fs.promises.mkdir(path.dirname(report), { recursive: true });
  try {
    await fs.promises.writeFile(bundleStage, bundleBytes);
    await fs.promises.writeFile(reportStage, reportBytes);
    try { await fs.promises.rename(output, bundleBackup); bundleBackedUp = true; } catch (error) { if (error?.code !== "ENOENT") throw error; }
    try { await fs.promises.rename(report, reportBackup); reportBackedUp = true; } catch (error) { if (error?.code !== "ENOENT") throw error; }
    await fs.promises.rename(bundleStage, output); bundleCommitted = true;
    await fs.promises.rename(reportStage, report); reportCommitted = true;
    await Promise.all([
      fs.promises.rm(bundleBackup, { force: true }),
      fs.promises.rm(reportBackup, { force: true }),
    ]);
  } catch (error) {
    await fs.promises.rm(bundleStage, { force: true }).catch(() => {});
    await fs.promises.rm(reportStage, { force: true }).catch(() => {});
    if (bundleCommitted) await fs.promises.rm(output, { force: true }).catch(() => {});
    if (reportCommitted) await fs.promises.rm(report, { force: true }).catch(() => {});
    if (bundleBackedUp) await fs.promises.rename(bundleBackup, output).catch(() => {});
    if (reportBackedUp) await fs.promises.rename(reportBackup, report).catch(() => {});
    throw error;
  } finally {
    await fs.promises.rm(bundleStage, { force: true }).catch(() => {});
    await fs.promises.rm(reportStage, { force: true }).catch(() => {});
    if (bundleCommitted) await fs.promises.rm(bundleBackup, { force: true }).catch(() => {});
    if (reportCommitted) await fs.promises.rm(reportBackup, { force: true }).catch(() => {});
  }
}

async function syncPublicReferenceSprites({ root, modDir, units, checkOnly }) {
  const packRoot = path.resolve(modDir);
  const publicRoot = path.resolve(root, "packages", "client-ui", "public");
  const sprites = (units ?? []).filter((unit) => unit?.sprite).map((unit) => ({ unitId: unit.id, ...unit.sprite }));
  const copies = [];
  for (const sprite of sprites) {
    const relative = sprite.file.split("/").join(path.sep);
    const source = path.resolve(packRoot, relative);
    const target = path.resolve(publicRoot, relative);
    if (!source.startsWith(`${packRoot}${path.sep}`) || !target.startsWith(`${publicRoot}${path.sep}`)) {
      throw new Error(`UnsafePublicSpritePath: ${sprite.file}`);
    }
    const sourceBytes = await fs.promises.readFile(source);
    if (sourceBytes.byteLength !== sprite.bytes || sha256(sourceBytes) !== sprite.sha256) {
      throw new Error(`PublicSpritePinMismatch: ${sprite.file} differs from its declared pin`);
    }
    copies.push({ sprite, source, target, sourceBytes });
  }

  if (checkOnly) {
    for (const { sprite, target, sourceBytes } of copies) {
      const existing = readIfExists(target);
      if (!existing || !existing.equals(sourceBytes)) throw new Error(`PublicSpriteOutOfSync: ${sprite.file}`);
    }
    return;
  }

  for (const { source, target } of copies) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const stage = `${target}.staging-${process.pid}-${Date.now()}`;
    try {
      await fs.promises.copyFile(source, stage);
      await fs.promises.rename(stage, target);
    } catch (error) {
      await fs.promises.rm(stage, { force: true }).catch(() => {});
      throw error;
    }
  }
}

async function run(argv) {
  const args = parseArgs(argv);
  if (args === null) return;
  const artifacts = await createBundleArtifacts({ root: args.root, modDir: args.modDir, outPath: args.output, publicDistribution: args.publicDistribution });
  const bundleBytes = Buffer.from(artifacts.bundleText, "utf8"), reportBytes = Buffer.from(artifacts.reportText, "utf8");
  const syncSprites = args.publicDistribution && path.resolve(args.output) === DEFAULT_OUTPUT && artifacts.report.mod.id === "reference_embers";
  if (args.check) {
    if (syncSprites) await syncPublicReferenceSprites({ root: args.root, modDir: args.modDir, units: JSON.parse(artifacts.bundleText).units, checkOnly: true });
    const existingBundle = readIfExists(args.output), existingReport = readIfExists(args.report);
    if (!existingBundle || !existingReport || !existingBundle.equals(bundleBytes) || !existingReport.equals(reportBytes)) throw new Error(`BundleArtifactsStale: ${relativePath(args.root, args.output)} or ${relativePath(args.root, args.report)} differs from generated content`);
    console.log(`Bundle artifacts verified: ${relativePath(args.root, args.output)}`);
    console.log(`modHash=${artifacts.report.bundle.modHash}`);
    console.log(`contentHash=${artifacts.report.bundle.contentHash}`);
    return;
  }
  if (syncSprites) await syncPublicReferenceSprites({ root: args.root, modDir: args.modDir, units: JSON.parse(artifacts.bundleText).units, checkOnly: false });
  await atomicWriteArtifacts(args.output, bundleBytes, args.report, reportBytes);
  console.log(`Wrote ${relativePath(args.root, args.output)} from ${relativePath(args.root, args.modDir)}`);
  console.log(`Wrote ${relativePath(args.root, args.report)}`);
  console.log(`modHash=${artifacts.report.bundle.modHash}`);
  console.log(`contentHash=${artifacts.report.bundle.contentHash}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) run(process.argv.slice(2)).catch((error) => { console.error(`bundle-mod failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
