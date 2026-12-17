import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMatch, isKnownCombatEvent, ModHashContractError, normalizeModHash, parseMatchSnapshot, prepareEnginePlugin, readSnapshot } from "./bridge.ts";
import initWasm, { WasmMatch } from "./wasm-pkg/engine_wasm.js";
import { hashCanonicalBundle } from "@tft/plugin-loader";
import type { MatchSnapshot } from "./types.ts";

const event = {
  sequence: 0,
  tick: 7,
  source: 1,
  target: 2,
  effect_type: "DAMAGE",
  amount: 12,
  remaining_hp: 88,
  remaining_shield: 0,
  future_event_field: { preserved: true },
};

const player = {
  player_id: 0,
  hp: 20,
  gold: 5,
  xp: 0,
  level: 1,
  shop_ready: false,
  shop: [],
  bench: [],
  board: [],
};

let wasmReady: Promise<unknown> | null = null;

function ensureTestWasm(): Promise<unknown> {
  wasmReady ??= initWasm({
    module_or_path: readFileSync(new URL("./wasm-pkg/engine_wasm_bg.wasm", import.meta.url)),
  });
  return wasmReady;
}

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    phase: "shop",
    round: 1,
    players: [player, { ...player, player_id: 1, shop_ready: true }],
    state_hash: "9007199254740993",
    winner_player: null,
    combat_events: [event],
    future_snapshot_field: "preserved",
    ...overrides,
  };
}

test("validates the engine event discriminant and numeric combat payload", () => {
  const parsed = parseMatchSnapshot(JSON.stringify(snapshot())) as MatchSnapshot;
  const combat = parsed.combat_events?.[0];

  assert.equal(parsed.state_hash, "9007199254740993");
  assert.ok(combat);
  assert.equal(combat.effect_type, "DAMAGE");
  assert.equal(combat.source, 1);
  assert.equal(combat.target, 2);
  assert.equal(combat.tick, 7);
  assert.equal(combat.amount, 12);
  assert.deepEqual(combat.future_event_field, { preserved: true });
  assert.equal(parsed.future_snapshot_field, "preserved");
});

test("preserves a complete validated rule profile identity on snapshots", () => {
  const rule_profile_digest = "a".repeat(64);
  const parsed = parseMatchSnapshot(JSON.stringify(snapshot({
    rule_profile_id: "abu-legacy-v1",
    rule_profile_digest,
  })));

  assert.equal(parsed.rule_profile_id, "abu-legacy-v1");
  assert.equal(parsed.rule_profile_digest, rule_profile_digest);
  assert.throws(
    () => parseMatchSnapshot(JSON.stringify(snapshot({ rule_profile_id: "abu-legacy-v1" }))),
    /rule_profile_id and rule_profile_digest together/,
  );
});

test("accepts an unknown future event type without fabricating a replacement", () => {
  const unknown = { ...event, effect_type: "FUTURE_EFFECT", future_payload: 9 };
  const parsed = parseMatchSnapshot(JSON.stringify(snapshot({ combat_events: [unknown] })));

  assert.equal(parsed.combat_events?.[0]?.effect_type, "FUTURE_EFFECT");
  assert.equal(parsed.combat_events?.[0]?.future_payload, 9);
  assert.equal(isKnownCombatEvent(parsed.combat_events?.[0]!), false);
});

test("validates every known engine combat effect_type at runtime", () => {
  for (const effect_type of ["DAMAGE", "HEAL", "SHIELD", "STUN", "STAT_MOD"]) {
    const parsed = parseMatchSnapshot(JSON.stringify(snapshot({
      combat_events: [{ ...event, effect_type }],
    })));
    const combat = parsed.combat_events?.[0];

    assert.ok(combat);
    assert.equal(combat.effect_type, effect_type);
    assert.equal(isKnownCombatEvent(combat), true);
  }
});

test("accepts both inclusive engine board cell boundaries", () => {
  for (const cell of [[0, 0], [3, 1]] as const) {
    const board = [{ instance_id: 1, def_id: "u", cost: 1, cell }];
    const parsed = parseMatchSnapshot(JSON.stringify(snapshot({
      players: [{ ...player, board }, { ...player, player_id: 1, shop_ready: true }],
    })));

    assert.deepEqual(parsed.players[0]?.board[0]?.cell, cell);
  }
});

test("rejects a board cell x coordinate above the engine limit", () => {
  const board = [{ instance_id: 1, def_id: "u", cost: 1, cell: [4, 0] }];
  assert.throws(
    () => parseMatchSnapshot(JSON.stringify(snapshot({
      players: [{ ...player, board }, { ...player, player_id: 1, shop_ready: true }],
    }))),
    /MatchSnapshot\.players\[0\]\.board\[0\]\.cell\[0\]/i,
  );
});

test("rejects a board cell y coordinate above the engine limit", () => {
  const board = [{ instance_id: 1, def_id: "u", cost: 1, cell: [0, 2] }];
  assert.throws(
    () => parseMatchSnapshot(JSON.stringify(snapshot({
      players: [{ ...player, board }, { ...player, player_id: 1, shop_ready: true }],
    }))),
    /MatchSnapshot\.players\[0\]\.board\[0\]\.cell\[1\]/i,
  );
});

test("validates the structural PlayerSnapshot and BoardUnit contract", () => {
  const invalidCases: Array<[string, Record<string, unknown>]> = [
    ["players[0].player_id", { players: [{ ...player, player_id: "0" }, { ...player, player_id: 1 }] }],
    ["players[0].hp", { players: [{ ...player, hp: "20" }, { ...player, player_id: 1 }] }],
    ["players[0].shop[0]", { players: [{ ...player, shop: [42] }, { ...player, player_id: 1 }] }],
    ["players[0].bench[0]", { players: [{ ...player, bench: [{ instance_id: 1 }] }, { ...player, player_id: 1 }] }],
    ["players[0].board[0].cell", { players: [{ ...player, board: [{ instance_id: 1, def_id: "u", cost: 1, cell: [0] }] }, { ...player, player_id: 1 }] }],
    ["players[0].board[0].cell[0]", { players: [{ ...player, board: [{ instance_id: 1, def_id: "u", cost: 1, cell: [255, 255] }] }, { ...player, player_id: 1 }] }],
  ];

  for (const [path, overrides] of invalidCases) {
    const escapedPath = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.throws(
      () => parseMatchSnapshot(JSON.stringify(snapshot(overrides))),
      new RegExp(`MatchSnapshot\\.${escapedPath}`, "i"),
    );
  }
});

test("accepts legacy units without stars and rejects invalid upgrade tiers", () => {
  const legacy = parseMatchSnapshot(JSON.stringify(snapshot({
    players: [{ ...player, bench: [{ instance_id: 1, def_id: "u", cost: 1 }] }, { ...player, player_id: 1 }],
  })));
  assert.equal(legacy.players[0]?.bench[0]?.star, undefined);

  for (const star of [0, 4, 1.5, "2"]) {
    assert.throws(
      () => parseMatchSnapshot(JSON.stringify(snapshot({
        players: [{ ...player, bench: [{ instance_id: 1, def_id: "u", cost: 1, star }] }, { ...player, player_id: 1 }],
      }))),
      /MatchSnapshot\.players\[0\]\.bench\[0\]\.star/i,
    );
  }
});

test("rejects invalid phase, state hash, actor, target, tick, and numeric payload", () => {
  const invalidCases: Array<[string, string, Record<string, unknown>]> = [
    ["phase", "phase", { phase: "combatting" }],
    ["state hash", "state_hash", { state_hash: "not-a-decimal" }],
    ["unsafe numeric state hash", "state_hash", { state_hash: Number.MAX_SAFE_INTEGER + 2 }],
    ["actor", "actor", { combat_events: [{ ...event, source: -1 }] }],
    ["target", "target", { combat_events: [{ ...event, target: 1.5 }] }],
    ["tick", "tick", { combat_events: [{ ...event, tick: -1 }] }],
    ["numeric payload", "amount", { combat_events: [{ ...event, amount: "12" }] }],
  ];

  for (const [label, field, overrides] of invalidCases) {
    assert.throws(
      () => parseMatchSnapshot(JSON.stringify(snapshot(overrides))),
      new RegExp(`MatchSnapshot.*${field}`, "i"),
    );
  }
});

test("rejects a snapshot with winner_player omitted", () => {
  const legacy = snapshot();
  delete legacy.winner_player;

  assert.throws(
    () => parseMatchSnapshot(JSON.stringify(legacy)),
    /MatchSnapshot\.winner_player.*required/i,
  );
});

test("preserves a legacy snapshot without combat_events without fabricating a field", () => {
  const legacy = snapshot();
  delete legacy.combat_events;

  const parsed = parseMatchSnapshot(JSON.stringify(legacy));

  assert.equal(Object.hasOwn(parsed, "combat_events"), false);
  assert.equal(parsed.combat_events, undefined);
});

test("accepts a safe numeric state hash from a legacy snapshot unchanged", () => {
  const legacy = snapshot({ state_hash: 123456789 });

  const parsed = parseMatchSnapshot(JSON.stringify(legacy));

  assert.equal(parsed.state_hash, 123456789);
});

test("accepts legacy decimal hash strings with leading zeroes without rewriting them", () => {
  const legacy = snapshot({ state_hash: "00009007199254740993" });

  const parsed = parseMatchSnapshot(JSON.stringify(legacy));

  assert.equal(parsed.state_hash, "00009007199254740993");
});

test("keeps known and future combat event types separate through the runtime guard", () => {
  for (const effect_type of ["DAMAGE", "HEAL", "SHIELD", "STUN", "STAT_MOD"]) {
    const parsed = parseMatchSnapshot(JSON.stringify(snapshot({
      combat_events: [{ ...event, effect_type }],
    })));
    assert.equal(isKnownCombatEvent(parsed.combat_events?.[0]!), true);
  }

  const future = parseMatchSnapshot(JSON.stringify(snapshot({
    combat_events: [{ ...event, effect_type: "FUTURE_EFFECT" }],
  })));
  assert.equal(isKnownCombatEvent(future.combat_events?.[0]!), false);
});

test("App reads snapshots through the bridge helper and handles contract errors", () => {
  const app = readFileSync(new URL("./ui/app.ts", import.meta.url), "utf8");

  assert.match(app, /readSnapshot\(this\.match\)/);
  assert.match(app, /SnapshotContractError/);
  assert.doesNotMatch(app, /JSON\.parse\(this\.match\.snapshot_json\(\)\)/);
  assert.match(app, /contractErrorEl/);
  assert.match(app, /aria-live.*assertive/);
  assert.match(app, /Recarregue a partida/);
});

test("match boot keeps failures visible after the product shell mounts", () => {
  const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  const shell = readFileSync(new URL("./app/shell.ts", import.meta.url), "utf8");

  assert.match(main, /productShell\.showMatchLoading/);
  assert.match(main, /productShell\.showMatchError/);
  assert.match(main, /bootGeneration/);
  assert.match(shell, /match-boot-card/);
  assert.match(shell, /A coleção não carregou/);
});

test("smoke tests the generated WASM artifact state hash contract", async () => {
  const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const plugin = readJson("../../../packages/client-ui/public/reference-mod.json");
  await ensureTestWasm();

  const { modHash, ...pluginWithoutHash } = plugin as Record<string, unknown>;
  const match = new WasmMatch(JSON.stringify({ ...prepareEnginePlugin(pluginWithoutHash) as Record<string, unknown>, mod_hash: modHash }), 42n);
  const initial = JSON.parse(match.snapshot_json()) as {
    players: Array<{ shop: Array<unknown | null>; bench: Array<{ instance_id: number }> }>;
  };
  const shopIndex = initial.players[0]?.shop.findIndex((offer) => offer !== null) ?? -1;
  assert.notEqual(shopIndex, -1);
  match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: shopIndex }));

  const afterBuy = JSON.parse(match.snapshot_json()) as typeof initial;
  const instanceId = afterBuy.players[0]?.bench[0]?.instance_id;
  assert.equal(typeof instanceId, "number");
  match.apply(0, JSON.stringify({
    type: "place_unit",
    unit_instance_id: instanceId,
    cell: [0, 0],
  }));
  match.apply(0, JSON.stringify({ type: "end_shop_phase" }));

  const parsed = JSON.parse(match.snapshot_json()) as {
    state_hash: unknown;
    combat_events?: unknown[];
  };

  assert.equal(typeof parsed.state_hash, "string");
  assert.match(parsed.state_hash as string, /^[0-9]+$/);
  assert.ok(Array.isArray(parsed.combat_events));
  assert.ok(parsed.combat_events.length > 0);
  assert.equal(match.state_hash(), parsed.state_hash);
});

test("generated WASM combines three equal copies into one two-star unit", async () => {
  await ensureTestWasm();
  const plugin = {
    manifest: { id: "upgrade-test", name: "Upgrade Test", version: "1.0.0", api_version: "1.0.0" },
    units: [{
      id: "unit-a",
      name: "Unit A",
      cost: 1,
      traits: [],
      stats: { hp: 100, atk: 10, armor: 0, mr: 0, range: 1, attack_speed_milli: 500 },
    }],
    traits: [],
    abilities: [],
  };
  const modHash = await hashCanonicalBundle(plugin);
  const match = new WasmMatch(JSON.stringify({ ...plugin, mod_hash: modHash }), 7n);

  match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: 0 }));
  match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: 1 }));
  const events = JSON.parse(match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: 2 }))) as Array<{ type: string; star?: number }>;
  const snapshot = JSON.parse(match.snapshot_json()) as {
    players: Array<{ bench: Array<{ def_id: string; star?: number }> }>;
  };

  assert.deepEqual(snapshot.players[0]?.bench, [{
    instance_id: 1,
    def_id: "unit-a",
    cost: 1,
    star: 2,
  }]);
  assert.ok(events.some((event) => event.type === "unit_upgraded" && event.star === 2));

  match.apply(0, JSON.stringify({ type: "place_unit", unit_instance_id: 1, cell: [0, 0] }));
  match.apply(0, JSON.stringify({ type: "end_shop_phase" }));
  const combat = JSON.parse(match.snapshot_json()) as {
    combat_events?: Array<{ effect_type: string; amount: number }>;
  };
  assert.ok(combat.combat_events?.some((event) => event.effect_type === "DAMAGE" && event.amount === 18));
});

test("generated WASM cascades nine copies into one three-star survivor", async () => {
  await ensureTestWasm();
  const plugin = {
    manifest: { id: "cascade-test", name: "Cascade Test", version: "1.0.0", api_version: "1.0.0" },
    units: [{
      id: "unit-a",
      name: "Unit A",
      cost: 1,
      traits: [],
      stats: { hp: 100, atk: 10, armor: 0, mr: 0, range: 1, attack_speed_milli: 500 },
    }],
    traits: [],
    abilities: [],
  };
  const modHash = await hashCanonicalBundle(plugin);
  const match = new WasmMatch(JSON.stringify({ ...plugin, mod_hash: modHash }), 7n);
  let events: Array<{ type: string; instance_id?: number; star?: number }> = [];

  // One unit per first round, five in the second, and one in the third. The
  // deterministic income curve supplies exactly enough gold for nine copies.
  for (const shopIndex of [0, 1, 2]) {
    events = events.concat(JSON.parse(match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: shopIndex }))));
  }
  match.apply(0, JSON.stringify({ type: "end_shop_phase" }));
  for (const shopIndex of [0, 1, 2, 3, 4]) {
    events = events.concat(JSON.parse(match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: shopIndex }))));
  }
  match.apply(0, JSON.stringify({ type: "end_shop_phase" }));
  const roundThree = JSON.parse(match.snapshot_json()) as { players: Array<{ shop: Array<unknown | null> }> };
  const finalShopIndex = roundThree.players[0]?.shop.findIndex((offer) => offer !== null) ?? -1;
  assert.notEqual(finalShopIndex, -1);
  events = events.concat(JSON.parse(match.apply(0, JSON.stringify({ type: "buy_unit", shop_index: finalShopIndex }))));

  const snapshot = JSON.parse(match.snapshot_json()) as {
    players: Array<{ bench: Array<{ instance_id: number; def_id: string; star?: number }> }>;
  };
  assert.deepEqual(snapshot.players[0]?.bench, [{ instance_id: 1, def_id: "unit-a", cost: 1, star: 3 }]);
  assert.deepEqual(events.filter((event) => event.type === "unit_upgraded").map((event) => event.star), [2, 2, 2, 3]);
  assert.equal(events.filter((event) => event.type === "unit_upgraded").at(-1)?.instance_id, 1);
});

test("createMatch rejects a missing modHash without reaching WASM", async () => {
  const plugin = { manifest: { id: "x" }, units: [], traits: [], abilities: [] };

  await assert.rejects(
    () => createMatch(plugin, 42n, undefined as unknown as string),
    (error: unknown) => error instanceof ModHashContractError && /required/i.test(error.message),
  );
  await assert.rejects(
    () => createMatch(plugin, 42n, ""),
    (error: unknown) => error instanceof ModHashContractError && /required/i.test(error.message),
  );
});

test("createMatch rejects a malformed modHash without reaching WASM", async () => {
  const plugin = { manifest: { id: "x" }, units: [], traits: [], abilities: [] };

  for (const modHash of ["abc", "0".repeat(63), "0".repeat(65), "z".repeat(64), "not-a-hash", 42 as unknown as string, null as unknown as string]) {
    await assert.rejects(
      () => createMatch(plugin, 42n, modHash as string),
      (error: unknown) => error instanceof ModHashContractError && /64-character SHA-256 hex/i.test(error.message),
    );
  }
});

test("normalizeModHash lowercases canonical identities and rejects the rest", () => {
  const upper = "AB".repeat(32);
  assert.equal(normalizeModHash(upper), upper.toLowerCase());
  assert.throws(() => normalizeModHash(undefined), ModHashContractError);
  assert.throws(() => normalizeModHash(""), ModHashContractError);
  assert.throws(() => normalizeModHash("0".repeat(63)), ModHashContractError);
  assert.throws(() => normalizeModHash("z".repeat(64)), ModHashContractError);
});

test("createMatch forwards the canonical lowercase mod_hash to WASM", async () => {
  const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const plugin = readJson("../../../packages/client-ui/public/reference-mod.json") as Record<string, unknown>;
  const { modHash, ...pluginWithoutHash } = plugin;
  assert.match(modHash as string, /^[0-9a-f]{64}$/);

  const match = await createMatch(pluginWithoutHash, 42n, (modHash as string).toUpperCase());
  const parsed = parseMatchSnapshot(match.snapshot_json());

  assert.equal(parsed.phase, "shop");
  const replayJson = match.export_replay_json(modHash as string);
  assert.ok(replayJson.includes(modHash as string));
});

test("reads the core snapshot JSON once without rewriting its event stream", () => {
  const coreJson = JSON.stringify(snapshot());
  let calls = 0;
  const match = {
    snapshot_json: () => {
      calls += 1;
      return coreJson;
    },
  };

  const parsed = readSnapshot(match);

  assert.equal(calls, 1);
  assert.deepEqual(parsed, JSON.parse(coreJson));
});
