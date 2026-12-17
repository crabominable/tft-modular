import test from "node:test";
import assert from "node:assert/strict";
import { prepareBundleForMatch } from "./bundle.ts";

test("prepares a locally generated bundle with the semantic hash required by replay", async () => {
  const bundle = await prepareBundleForMatch({
    manifest: {
      id: "procedural_fallback",
      name: "Procedural Training Ground",
      version: "0.1.0",
      api_version: "1.0.0",
    },
    units: [{
      id: "fallback_guard",
      name: "Fallback Guard",
      cost: 1,
      traits: [],
      ability_id: "fallback_strike",
      stats: { hp: 500, atk: 35, armor: 10, mr: 10, range: 1, attack_speed_milli: 700 },
    }],
    traits: [],
    abilities: [{
      id: "fallback_strike",
      name: "Training Strike",
      mana_cost: 60,
      trigger: "ON_CAST",
      targeting: { type: "NEAREST_ENEMY", count: 1 },
      effects: [{ type: "DAMAGE", amount: 80, scaling: "NONE" }],
    }],
  });

  assert.match(bundle.modHash ?? "", /^[0-9a-f]{64}$/);
});
