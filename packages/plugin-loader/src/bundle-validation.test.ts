import test from "node:test";
import assert from "node:assert/strict";
import referenceBundle from "../../client-ui/public/reference-mod.json" with { type: "json" };
import { validatePluginBundle } from "./validate.ts";
import { hashCanonicalBundle } from "./hash.ts";
import { loadPackFromFiles, loadPackFromJson } from "./load-core.ts";
import { MAX_ASSET_BYTES } from "./limits.ts";

function validBundle() {
  return {
    manifest: {
      id: "test_pack",
      name: "Test Pack",
      version: "0.1.0",
      api_version: "1.0.0",
    },
    units: [
      {
        id: "unit",
        name: "Unit",
        cost: 1,
        traits: ["trait"],
        ability_id: "ability",
        stats: { hp: 100, atk: 10, range: 1, attack_speed_milli: 500 },
      },
    ],
    traits: [
      {
        id: "trait",
        name: "Trait",
        breakpoints: [{ min_units: 1, modifiers: [{ stat: "atk", amount: 1 }] }],
      },
    ],
    abilities: [
      {
        id: "ability",
        name: "Ability",
        trigger: "ON_CAST",
        targeting: { type: "SELF" },
        effects: [{ type: "HEAL", amount: 1 }],
      },
    ],
  };
}

function minimalPackFiles(asset?: [string, Uint8Array]): Map<string, Uint8Array> {
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>([
    [
      "manifest.json",
      enc.encode(
        JSON.stringify({
          id: "asset_pack",
          name: "Asset Pack",
          version: "0.1.0",
          api_version: "1.0.0",
        }),
      ),
    ],
  ]);
  if (asset) files.set(asset[0], asset[1]);
  return files;
}

test("rejects malformed bundle JSON shapes with actionable schema errors", async () => {
  const result = await validatePluginBundle({ manifest: "not an object" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /InvalidManifest|schema|object/i);
});

test("rejects bundle links to missing definitions", async () => {
  const bundle = validBundle();
  bundle.units[0].traits = ["missing_trait"];
  const result = await validatePluginBundle(bundle);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /UnknownTrait/);
});

test("rejects an API version the engine does not support", async () => {
  const bundle = validBundle();
  bundle.manifest.api_version = "2.0.0";
  const result = await validatePluginBundle(bundle);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /IncompatibleApiVersion/);
});

test("rejects invalid numeric ranges before the engine consumes the bundle", async () => {
  const bundle = validBundle();
  bundle.units[0].stats.hp = 0;
  const result = await validatePluginBundle(bundle);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /InvalidUnit|minimum|range/i);
});

test("rejects a declared hash that does not match canonical content", async () => {
  const bundle = { ...validBundle(), modHash: "0".repeat(64) };
  const result = await validatePluginBundle(bundle);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /HashMismatch/);
});

test("returns the canonical hash and normalizes a bundle without a declaration", async () => {
  const bundle = validBundle();
  const result = await validatePluginBundle(bundle);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.modHash, await hashCanonicalBundle(bundle));
    assert.equal(result.value.modHash, result.modHash);
  }
});

test("reference bundle carries the hash produced by unified validation", async () => {
  const result = await validatePluginBundle(referenceBundle);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.modHash, result.modHash);
});

test("JSON bundles expose only their semantic hash, not a full content hash", async () => {
  const result = await loadPackFromJson(validBundle());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.match(result.modHash, /^[0-9a-f]{64}$/);
    assert.equal(result.contentHash, undefined);
  }
});

test("canonical hash ignores only the top-level declaration", async () => {
  const first = { ...validBundle(), modHash: "a" };
  const second = { ...validBundle(), modHash: "b" };
  assert.equal(await hashCanonicalBundle(first), await hashCanonicalBundle(second));

  const nestedA = { ...validBundle(), metadata: { modHash: "a" } };
  const nestedB = { ...validBundle(), metadata: { modHash: "b" } };
  assert.notEqual(await hashCanonicalBundle(nestedA), await hashCanonicalBundle(nestedB));
});

test("full pack hash changes when an asset changes", async () => {
  const png = (trailer: number): Uint8Array => {
    const out = new Uint8Array(34);
    out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(out.buffer);
    view.setUint32(8, 13, false);
    out.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, 512, false);
    view.setUint32(20, 512, false);
    out[24] = 8;
    out[25] = 2;
    out[33] = trailer;
    return out;
  };
  const first = await loadPackFromFiles(
    minimalPackFiles(["assets/icon.png", png(1)]),
  );
  const second = await loadPackFromFiles(
    minimalPackFiles(["assets/icon.png", png(2)]),
  );
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok && second.ok) {
    assert.equal(first.modHash, second.modHash);
    assert.notEqual(first.contentHash, second.contentHash);
  }
});

test("full pack hash includes otherwise-unused pack files", async () => {
  const firstFiles = minimalPackFiles();
  const secondFiles = minimalPackFiles();
  firstFiles.set("notes.txt", new Uint8Array([1]));
  secondFiles.set("notes.txt", new Uint8Array([2]));
  const first = await loadPackFromFiles(firstFiles);
  const second = await loadPackFromFiles(secondFiles);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok && second.ok) {
    assert.equal(first.modHash, second.modHash);
    assert.notEqual(first.contentHash, second.contentHash);
  }
});

test("rejects unsupported asset extensions", async () => {
  const result = await loadPackFromFiles(
    minimalPackFiles(["assets/icon.gif", new Uint8Array([1])]),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsupportedAssetType|asset/i);
});

test("rejects assets larger than the per-asset limit", async () => {
  const result = await loadPackFromFiles(
    minimalPackFiles(["assets/icon.png", new Uint8Array(MAX_ASSET_BYTES + 1)]),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /AssetTooLarge|MAX_ASSET_BYTES|asset/i);
});
