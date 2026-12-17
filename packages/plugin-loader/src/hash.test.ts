import test from "node:test";
import assert from "node:assert/strict";
import { hashCanonicalBundle, hashCanonicalPack, projectBundleForHash } from "./hash.ts";

test("hashCanonicalPack orders paths by UTF-8 bytes", async () => {
  const files = new Map<string, Uint8Array>([
    [String.fromCodePoint(0x10000) + ".txt", new Uint8Array([2])],
    [String.fromCodePoint(0xe000) + ".txt", new Uint8Array([1])],
  ]);

  assert.equal(
    await hashCanonicalPack(files),
    "b85f832dd3b85ef8c9017f06fd5cffd3560543e4f70f298413564295de68cfe7",
  );
});

test("hashCanonicalPack includes permitted assets in the canonical digest", async () => {
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>([
    ["manifest.json", enc.encode("{}")],
    ["assets/icon.png", enc.encode("asset")],
  ]);

  assert.equal(
    await hashCanonicalPack(files),
    "39465506da10d4e721444d9f3ee0702e7ac1643507ec7ea72c6ae0df05566094",
  );
});

function semanticBundle() {
  return {
    manifest: { id: "art_pack", name: "Art Pack", version: "0.1.0", api_version: "1.0.0" },
    units: [{
      id: "scout",
      name: "Scout",
      cost: 1,
      traits: [],
      stats: { hp: 100, atk: 10, range: 1, attack_speed_milli: 500 },
    }],
    traits: [],
    abilities: [],
  } as Record<string, unknown>;
}

/** Same local projection the client applies before crossing into WASM. */
function prepareEnginePluginLike(bundle: Record<string, unknown>): Record<string, unknown> {
  return {
    ...bundle,
    units: (bundle.units as Array<Record<string, unknown>>).map((unit) => {
      const { art: _art, art_url: _artUrl, ...engineUnit } = unit;
      return engineUnit;
    }),
  };
}

const ART_PIN = {
  file: "assets/scout.png",
  sha256: "0".repeat(64),
  bytes: 128,
  mime: "image/png",
  width: 256,
  height: 256,
};

test("hashCanonicalBundle ignores unit presentation metadata (art/art_url)", async () => {
  const base = await hashCanonicalBundle(semanticBundle());
  const withUrl = await hashCanonicalBundle({
    ...semanticBundle(),
    units: [{ ...(semanticBundle().units as unknown[])[0] as object, art_url: "assets/scout.png" }],
  });
  const withPin = await hashCanonicalBundle({
    ...semanticBundle(),
    units: [{
      ...(semanticBundle().units as unknown[])[0] as object,
      art_url: "assets/scout.png",
      art: ART_PIN,
    }],
  });
  assert.equal(withUrl, base);
  assert.equal(withPin, base);
});

test("hashCanonicalBundle matches the engine-side projection after prepareEnginePlugin", async () => {
  const full = {
    ...semanticBundle(),
    units: [{
      ...(semanticBundle().units as unknown[])[0] as object,
      art_url: "assets/scout.png",
      art: ART_PIN,
    }],
  };
  assert.equal(
    await hashCanonicalBundle(full),
    await hashCanonicalBundle(prepareEnginePluginLike(full)),
  );
});

test("hashCanonicalBundle still moves when gameplay changes", async () => {
  const base = await hashCanonicalBundle(semanticBundle());
  const gameplayChanged = {
    ...semanticBundle(),
    units: [{ ...(semanticBundle().units as unknown[])[0] as object, cost: 2 }],
  };
  assert.notEqual(await hashCanonicalBundle(gameplayChanged), base);
});

test("projectBundleForHash keeps gameplay keys and drops only presentation keys", () => {
  const projected = projectBundleForHash({
    ...semanticBundle(),
    units: [{
      ...(semanticBundle().units as unknown[])[0] as object,
      art_url: "assets/scout.png",
      art: ART_PIN,
    }],
  }) as Record<string, unknown>;
  const unit = (projected.units as Array<Record<string, unknown>>)[0]!;
  assert.equal("art" in unit, false);
  assert.equal("art_url" in unit, false);
  assert.equal(unit.cost, 1);
  assert.deepEqual(unit.stats, { hp: 100, atk: 10, range: 1, attack_speed_milli: 500 });
});

test("art bytes move contentHash while the semantic modHash stays fixed", async () => {
  const enc = new TextEncoder();
  const filesA = new Map<string, Uint8Array>([
    ["manifest.json", enc.encode(JSON.stringify(semanticBundle().manifest))],
    ["assets/scout.png", enc.encode("art-bytes-a")],
  ]);
  const filesB = new Map<string, Uint8Array>([
    ["manifest.json", enc.encode(JSON.stringify(semanticBundle().manifest))],
    ["assets/scout.png", enc.encode("art-bytes-b")],
  ]);
  assert.notEqual(await hashCanonicalPack(filesA), await hashCanonicalPack(filesB));
  assert.equal(await hashCanonicalBundle(semanticBundle()), await hashCanonicalBundle(semanticBundle()));
});
