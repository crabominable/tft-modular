import test from "node:test";
import assert from "node:assert/strict";
import { validateUnitJson, validateAbilityJson, validateTraitJson, validatePluginBundle, normalizeExpectedHash } from "./validate.ts";
import { loadPackFromFiles } from "./load.ts";

test("valid unit passes", () => {
  const unit = {
    id: "ember_scout",
    name: "Ember Scout",
    cost: 1,
    traits: ["emberkin"],
    ability_id: "spark_cut",
    stats: { hp: 500, atk: 45, armor: 10, mr: 10, range: 1, attack_speed_milli: 700 },
  };
  assert.equal(validateUnitJson(unit).ok, true);
});

test("unknown ability effect type fails at pack link stage later; unit schema still ok without ability body", () => {
  const bad = {
    id: "x",
    name: "X",
    cost: 1,
    traits: [],
    stats: { hp: 1, atk: 1, range: 1, attack_speed_milli: 100 },
  };
  // missing nothing required — ok
  assert.equal(validateUnitJson(bad).ok, true);
});

test("unit cost out of range fails schema", () => {
  const unit = {
    id: "x",
    name: "X",
    cost: 9,
    traits: [],
    stats: { hp: 1, atk: 1, range: 1, attack_speed_milli: 100 },
  };
  assert.equal(validateUnitJson(unit).ok, false);
});

test("invalid ability effect type fails schema", () => {
  const ability = {
    id: "boom",
    name: "Boom",
    trigger: "ON_CAST",
    targeting: { type: "SELF" },
    effects: [{ type: "NUKE_EVERYTHING", amount: 1 }],
  };
  assert.equal(validateAbilityJson(ability).ok, false);
});

test("rejects ability triggers that the current engine cannot execute", () => {
  const result = validateAbilityJson({
    id: "passive",
    name: "Passive",
    trigger: "ON_DEATH",
    targeting: { type: "SELF" },
    effects: [{ type: "DAMAGE", amount: 1 }],
  });
  assert.equal(result.ok, false);
});

test("bounds all cross-file identifiers before link validation", () => {
  const longId = "x".repeat(65);
  assert.equal(validateUnitJson({
    id: "unit",
    name: "Unit",
    cost: 1,
    traits: [longId],
    ability_id: longId,
    stats: { hp: 1, atk: 1, range: 1, attack_speed_milli: 100 },
  }).ok, false);
  assert.equal(validateTraitJson({ id: longId, name: "Trait", breakpoints: [{ min_units: 1, modifiers: [] }] }).ok, false);
  assert.equal(validateAbilityJson({
    id: longId,
    name: "Ability",
    trigger: "ON_CAST",
    targeting: { type: "SELF" },
    effects: [{ type: "DAMAGE", amount: 1 }],
  }).ok, false);
});

test("pack with bad cost is rejected at load", async () => {
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>([
    [
      "manifest.json",
      enc.encode(
        JSON.stringify({
          id: "bad_pack",
          name: "Bad",
          version: "0.1.0",
          api_version: "1.0.0",
        }),
      ),
    ],
    [
      "units/x.json",
      enc.encode(
        JSON.stringify({
          id: "x",
          name: "X",
          cost: 9,
          traits: [],
          stats: { hp: 1, atk: 1, range: 1, attack_speed_milli: 100 },
        }),
      ),
    ],
  ]);
  const result = await loadPackFromFiles(files);
  assert.equal(result.ok, false);
});

test("rejects malformed expected hashes instead of disabling verification", async () => {
  const bundle = {
    manifest: { id: "hash_pack", name: "Hash Pack", version: "0.1.0", api_version: "1.0.0" },
    units: [],
    traits: [],
    abilities: [],
  };
  for (const expectedHash of ["mod:", "   ", "mod:   "]) {
    const result = await validatePluginBundle(bundle, { expectedHash });
    assert.equal(result.ok, false, expectedHash);
    if (!result.ok) assert.match(result.errors.join("; "), /InvalidHash/);
  }
});

test("normalizes only strict 64-hex expected hashes", () => {
  assert.equal(normalizeExpectedHash(` mod:${"A".repeat(64)} `), "a".repeat(64));
  assert.throws(() => normalizeExpectedHash(""), /InvalidHash/);
  assert.throws(() => normalizeExpectedHash("mod:"), /InvalidHash/);
});

test("rejects runtime non-string expected hashes with InvalidHash", async () => {
  for (const expectedHash of [null, 42, {}, []]) {
    assert.throws(() => normalizeExpectedHash(expectedHash as never), /InvalidHash/);
    const result = await validatePluginBundle(
      {
        manifest: { id: "runtime-hash", name: "Runtime Hash", version: "0.1.0", api_version: "1.0.0" },
        units: [],
        traits: [],
        abilities: [],
      },
      { expectedHash: expectedHash as never },
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.errors.join("; "), /InvalidHash/);
  }
});
