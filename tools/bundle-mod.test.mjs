import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicWriteArtifacts } from "./bundle-mod.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "tools", "bundle-mod.mjs");

test("commits bundle and integrity artifacts with rollback-safe staging", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-atomic-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");
  await atomicWriteArtifacts(output, Buffer.from("bundle-v1"), report, Buffer.from("report-v1"));
  await atomicWriteArtifacts(output, Buffer.from("bundle-v2"), report, Buffer.from("report-v2"));
  assert.equal(await fs.readFile(output, "utf8"), "bundle-v2");
  assert.equal(await fs.readFile(report, "utf8"), "report-v2");
  assert.deepEqual((await fs.readdir(tempDir)).filter((name) => name.includes(".staging-") || name.includes(".backup-")), []);
});

async function fixtureDir(withAsset = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-"));
  await fs.writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      id: "ci_fixture",
      name: "CI Fixture",
      version: "0.1.0",
      api_version: "1.0.0",
    }),
  );
  await fs.writeFile(path.join(dir, "README.md"), "# Fixture\n");
  if (withAsset) {
    await fs.mkdir(path.join(dir, "assets"));
    await fs.writeFile(path.join(dir, "assets", "icon.png"), Buffer.from([0, 1, 2]));
  }
  return dir;
}

const STABLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" fill="#1a1a2e"/></svg>`;

async function fixtureDirWithPinnedArt() {
  const dir = await fixtureDir();
  const svgBytes = Buffer.from(STABLE_SVG, "utf8");
  const sha256 = crypto.createHash("sha256").update(svgBytes).digest("hex");
  await fs.mkdir(path.join(dir, "units"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "units", "scout.json"),
    JSON.stringify({
      id: "scout",
      name: "Scout",
      cost: 1,
      traits: [],
      stats: { hp: 500, atk: 35, armor: 10, mr: 10, range: 1, attack_speed_milli: 700 },
      art: { file: "assets/scout.svg", sha256, bytes: svgBytes.byteLength, mime: "image/svg+xml", width: 512, height: 512 },
    }),
  );
  await fs.mkdir(path.join(dir, "assets"), { recursive: true });
  await fs.writeFile(path.join(dir, "assets", "scout.svg"), svgBytes);
  return dir;
}

async function fixtureDirWithUnpinnedRemoteArt() {
  const dir = await fixtureDir();
  await fs.mkdir(path.join(dir, "units"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "units", "scout.json"),
    JSON.stringify({
      id: "scout",
      name: "Scout",
      cost: 1,
      traits: [],
      stats: { hp: 500, atk: 35, armor: 10, mr: 10, range: 1, attack_speed_milli: 700 },
      art_url: "https://example.com/scout.png",
    }),
  );
  return dir;
}

function runBundle(args) {
  return spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

async function fixtureDirWithDistribution(policy, extra = {}) {
  const dir = await fixtureDir();
  await fs.writeFile(
    path.join(dir, "distribution.json"),
    JSON.stringify({
      policy,
      owner: "Test",
      license: "Original test content",
      reviewStatus: "approved",
      reviewedAt: "2026-09-06",
      reviewVersion: "0.1.0",
      ...extra,
    }),
  );
  return dir;
}

async function readRepoFile(relativePath) {
  return fs.readFile(path.join(root, relativePath), "utf8");
}

test("writes deterministic bundle and CI integrity report", async () => {
  const modDir = await fixtureDir();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-out-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");

  const first = runBundle([
    "--mod-dir",
    modDir,
    "--output",
    output,
    "--report",
    report,
  ]);
  assert.equal(first.status, 0, first.stderr);
  const firstBundle = await fs.readFile(output, "utf8");
  const firstReport = await fs.readFile(report, "utf8");

  const second = runBundle([
    "--mod-dir",
    modDir,
    "--output",
    output,
    "--report",
    report,
  ]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await fs.readFile(output, "utf8"), firstBundle);
  assert.equal(await fs.readFile(report, "utf8"), firstReport);

  const bundle = JSON.parse(firstBundle);
  const integrity = JSON.parse(firstReport);
  assert.match(bundle.modHash, /^[0-9a-f]{64}$/);
  assert.equal(integrity.schemaVersion, 1);
  assert.equal(integrity.bundle.modHash, bundle.modHash);
  assert.match(integrity.bundle.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(integrity.files.map((entry) => entry.path), ["README.md", "manifest.json"]);
});

test("bundles packs with valid pinned local assets and records hashes", async () => {
  const modDir = await fixtureDirWithPinnedArt();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-pinned-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");

  const result = runBundle(["--mod-dir", modDir, "--output", output, "--report", report]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const bundle = JSON.parse(await fs.readFile(output, "utf8"));
  const integrity = JSON.parse(await fs.readFile(report, "utf8"));
  assert.match(bundle.units[0].art.sha256, /^[0-9a-f]{64}$/);
  const assetEntry = integrity.files.find((entry) => entry.path === "assets/scout.svg");
  assert.ok(assetEntry);
  assert.equal(assetEntry.sha256, bundle.units[0].art.sha256);
});

test("rejects tampered pinned assets without replacing existing artifacts", async () => {
  const modDir = await fixtureDirWithPinnedArt();
  await fs.writeFile(path.join(modDir, "assets", "scout.svg"), "<svg tampered></svg>");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-tampered-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");
  await fs.writeFile(output, "existing bundle\n");
  await fs.writeFile(report, "existing report\n");

  const result = runBundle(["--mod-dir", modDir, "--output", output, "--report", report]);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /AssetHashMismatch|hash|asset/i);
  assert.equal(await fs.readFile(output, "utf8"), "existing bundle\n");
  assert.equal(await fs.readFile(report, "utf8"), "existing report\n");
});

test("rejects unpinned remote art without replacing existing artifacts", async () => {
  const modDir = await fixtureDirWithUnpinnedRemoteArt();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-reject-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");
  await fs.writeFile(output, "existing bundle\n");
  await fs.writeFile(report, "existing report\n");

  const result = runBundle([
    "--mod-dir",
    modDir,
    "--output",
    output,
    "--report",
    report,
  ]);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /UnpinnedRemoteArt|unpinned|remote/i);
  assert.equal(await fs.readFile(output, "utf8"), "existing bundle\n");
  assert.equal(await fs.readFile(report, "utf8"), "existing report\n");
});

test("check mode detects stale artifacts without writing", async () => {
  const modDir = await fixtureDir();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-check-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");

  const generated = runBundle([
    "--mod-dir",
    modDir,
    "--output",
    output,
    "--report",
    report,
  ]);
  assert.equal(generated.status, 0, generated.stderr);
  const beforeBundle = await fs.readFile(output, "utf8");
  const beforeReport = await fs.readFile(report, "utf8");

  await fs.writeFile(
    path.join(modDir, "manifest.json"),
    JSON.stringify({
      id: "ci_fixture",
      name: "Changed Fixture",
      version: "0.1.0",
      api_version: "1.0.0",
    }),
  );
  const checked = runBundle([
    "--mod-dir",
    modDir,
    "--output",
    output,
    "--report",
    report,
    "--check",
  ]);
  assert.notEqual(checked.status, 0);
  assert.match(`${checked.stdout}\n${checked.stderr}`, /stale|mismatch|differ/i);
  assert.equal(await fs.readFile(output, "utf8"), beforeBundle);
  assert.equal(await fs.readFile(report, "utf8"), beforeReport);
});

test("bundles a pack declaring official policy and records it in the report", async () => {
  const modDir = await fixtureDirWithDistribution("official", { owner: "Test" });
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-official-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");

  const result = runBundle(["--mod-dir", modDir, "--output", output, "--report", report]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const bundle = JSON.parse(await fs.readFile(output, "utf8"));
  const integrity = JSON.parse(await fs.readFile(report, "utf8"));
  assert.match(bundle.modHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(integrity.distribution, {
    policy: "official",
    declared: true,
    eligibleForPublicBundle: true,
  });
  assert.ok(integrity.files.some((entry) => entry.path === "distribution.json"));
  // The sidecar is metadata only: the semantic bundle carries no trace of it.
  assert.equal("distribution" in bundle, false);
});

test("rejects packs declaring non-eligible policies without replacing artifacts", async () => {
  for (const policy of ["local-only", "linked", "metadata-indexed", "hosted"]) {
    const modDir = await fixtureDirWithDistribution(policy);
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-ineligible-"));
    const output = path.join(tempDir, "bundle.json");
    const report = path.join(tempDir, "bundle.integrity.json");
    await fs.writeFile(output, "existing bundle\n");
    await fs.writeFile(report, "existing report\n");

    const result = runBundle(["--mod-dir", modDir, "--output", output, "--report", report]);
    assert.notEqual(result.status, 0, policy);
    assert.match(`${result.stdout}\n${result.stderr}`, /PackNotDistributable/, policy);
    assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(`'${policy}'`), policy);
    assert.equal(await fs.readFile(output, "utf8"), "existing bundle\n");
    assert.equal(await fs.readFile(report, "utf8"), "existing report\n");
  }
});

test("rejects a malformed distribution sidecar without replacing artifacts", async () => {
  const modDir = await fixtureDir();
  await fs.writeFile(path.join(modDir, "distribution.json"), "{not json");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-badsid-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");
  await fs.writeFile(output, "existing bundle\n");
  await fs.writeFile(report, "existing report\n");

  const result = runBundle(["--mod-dir", modDir, "--output", output, "--report", report]);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /InvalidDistribution/);
  assert.equal(await fs.readFile(output, "utf8"), "existing bundle\n");
  assert.equal(await fs.readFile(report, "utf8"), "existing report\n");
});

test("public mode rejects undeclared packs and accepts official packs", async () => {
  const undeclaredDir = await fixtureDir();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-public-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");

  const rejected = runBundle([
    "--public",
    "--mod-dir",
    undeclaredDir,
    "--output",
    output,
    "--report",
    report,
  ]);
  assert.notEqual(rejected.status, 0);
  assert.match(`${rejected.stdout}\n${rejected.stderr}`, /PackNotDistributable/);
  assert.match(`${rejected.stdout}\n${rejected.stderr}`, /no distribution\.json sidecar/);

  const officialDir = await fixtureDirWithDistribution("official");
  const accepted = runBundle([
    "--public",
    "--mod-dir",
    officialDir,
    "--output",
    output,
    "--report",
    report,
  ]);
  assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`);
});

test("public default bundle ships reference-mod and rejects naruto-shinobi", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-default-"));
  const output = path.join(tempDir, "bundle.json");
  const report = path.join(tempDir, "bundle.integrity.json");

  // Third-party pack without a sidecar: local bundling still works, but the
  // public default bundle gate rejects it.
  const narutoDir = path.join(root, "mods", "naruto-shinobi");
  const narutoPublic = runBundle(["--public", "--mod-dir", narutoDir, "--output", output, "--report", report]);
  assert.notEqual(narutoPublic.status, 0);
  assert.match(`${narutoPublic.stdout}\n${narutoPublic.stderr}`, /PackNotDistributable/);

  // Original auditable pack: declared official, so the public gate accepts it.
  const referenceDir = path.join(root, "mods", "reference-mod");
  const referencePublic = runBundle(["--public", "--mod-dir", referenceDir, "--output", output, "--report", report]);
  assert.equal(referencePublic.status, 0, `${referencePublic.stdout}\n${referencePublic.stderr}`);

  const bundle = JSON.parse(await fs.readFile(output, "utf8"));
  const integrity = JSON.parse(await fs.readFile(report, "utf8"));
  assert.equal(bundle.manifest.id, "reference_embers");
  assert.equal("distribution" in bundle, false);
  assert.deepEqual(integrity.distribution, {
    policy: "official",
    declared: true,
    eligibleForPublicBundle: true,
  });
  assert.ok(integrity.files.some((entry) => entry.path === "distribution.json"));
  assert.equal(integrity.source, "mods/reference-mod");
});

test("public mode rejects an official pack with explicitly unverified provenance", async () => {
  const officialDir = await fixtureDirWithDistribution("official");
  await fs.writeFile(
    path.join(officialDir, "provenance.json"),
    JSON.stringify({ layer: "L3", reviewStatus: "UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED", records: [] }),
  );
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-bundle-provenance-"));
  const result = runBundle(["--public", "--mod-dir", officialDir, "--output", path.join(tempDir, "bundle.json"), "--report", path.join(tempDir, "report.json")]);
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /ProvenanceNotDistributable/);
  assert.match(`${result.stdout}\n${result.stderr}`, /APPROVED_L3_DEFAULT/);
});

test("keeps ABU public identity and the Ember Frontier default aligned", async () => {
  const readme = await readRepoFile("README.md");
  const release = await readRepoFile("docs/release.md");
  const index = await readRepoFile("packages/client-ui/index.html");
  const sitemap = await readRepoFile("packages/client-ui/public/sitemap.xml");
  const manifest = await readRepoFile("packages/client-ui/public/manifest.webmanifest");
  const packageJson = JSON.parse(await readRepoFile("package.json"));
  const bundler = await readRepoFile("tools/bundle-mod.mjs");

  assert.match(readme, /reference-mod/);
  assert.match(readme, /Ember Frontier/);
  assert.doesNotMatch(readme, /Naruto|Shinobi/i);
  assert.match(release, /reference-mod/);
  assert.match(release, /Ember Frontier/);
  assert.doesNotMatch(release, /Naruto|Shinobi/i);
  assert.match(index, /<title>ABU — Auto Battler Universe<\/title>/);
  assert.match(index, /property="og:title" content="ABU — Auto Battler Universe"/);
  assert.match(index, /name="twitter:title" content="ABU — Auto Battler Universe"/);
  // Structured data is intentionally not inlined: script-src stays CSP-safe.
  assert.doesNotMatch(index, /application\/ld\+json/);
  assert.doesNotMatch(index, /Naruto|Shinobi/i);
  assert.match(manifest, /"name": "ABU — Auto Battler Universe"/);
  assert.match(manifest, /"short_name": "ABU"/);
  assert.doesNotMatch(manifest, /Naruto|Shinobi/i);
  assert.match(sitemap, /reference-mod/);
  assert.match(sitemap, /Ember Frontier/);
  assert.match(packageJson.scripts["validate-mod"], /mods\/reference-mod$/);
  assert.match(packageJson.scripts["validate-naruto-pack"], /mods\/naruto-shinobi$/);
  assert.doesNotMatch(packageJson.scripts["verify:js"], /mods\/naruto-shinobi/);
  assert.match(packageJson.scripts["verify:js"], /mods\/reference-mod$/);
  assert.match(bundler, /modName = "reference-mod"/);
  assert.match(packageJson.scripts["bundle-mod"], /--public/);
  assert.match(packageJson.scripts["check:bundle"], /--public/);
});
