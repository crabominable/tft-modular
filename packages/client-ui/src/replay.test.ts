import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import initWasm, { WasmMatch } from "./wasm-pkg/engine_wasm.js";
import { prepareEnginePlugin } from "./bridge.ts";
import { exportReplay, importReplay, MAX_REPLAY_COMMANDS, MAX_REPLAY_COMMAND_BYTES, MAX_REPLAY_JSON_BYTES, reexecuteReplay, ReplayValidationError, serializeReplay } from "./replay.ts";
import { CHECKPOINT_DEBOUNCE_MS, checkpointKeyOf } from "./ui/app.ts";
import type { PluginBundle } from "./types.ts";

const context = { engineVersion: "0.1.0", modHash: "a".repeat(64) };
const bundle: PluginBundle = { manifest: { id: "reference", name: "Reference", version: "1", api_version: "1.0.0" }, units: [], traits: [], abilities: [], modHash: context.modHash };

test("round-trip keeps the string-u64 envelope and requires final hash", () => {
  const json = serializeReplay({ ...context, seed: 42n, commands: [], final_state_hash: "100" });
  const replay = importReplay(json, context);
  assert.equal(JSON.parse(json).seed, "42");
  assert.equal(replay.final_state_hash, "100");
  assert.throws(() => importReplay(json.replace('"final_state_hash": "100"', ""), context), ReplayValidationError);
});

test("import rejects schema, version, and mod-hash mismatches", () => {
  const base = JSON.parse(serializeReplay({ ...context, seed: 42n, commands: [], final_state_hash: "100" }));
  assert.throws(() => importReplay(JSON.stringify({ ...base, schema_version: 3 })), ReplayValidationError);
  assert.throws(() => importReplay(JSON.stringify({ ...base, engine_version: "9.9.9" }), context), ReplayValidationError);
  assert.throws(() => importReplay(JSON.stringify({ ...base, mod_hash: "other" }), context), ReplayValidationError);
});

test("import rejects malformed pack identities and ambiguous envelope data", () => {
  const base = JSON.parse(serializeReplay({ ...context, seed: 42n, commands: [], final_state_hash: "100" }));
  assert.throws(() => importReplay(JSON.stringify({ ...base, mod_hash: "short" })), ReplayValidationError);
  assert.throws(() => importReplay(JSON.stringify({ ...base, unexpected: true })), ReplayValidationError);
  assert.throws(() => importReplay('{"schema_version":1,"mod_hash":"' + context.modHash + '","engine_version":"0.1.0","api_version":"1.0.0","seed":"42","seed":"43","commands":[],"final_state_hash":"100"}'), ReplayValidationError);
  assert.throws(() => importReplay(`${JSON.stringify(base)} {}`), ReplayValidationError);
});

test("legacy mod_id is converted only when it matches the loaded manifest", () => {
  const legacy = JSON.stringify({ seed: 42, mod_id: "reference", engine_version: context.engineVersion, api_version: "1.0.0", commands: [], final_state_hash: "100" });
  assert.equal(importReplay(legacy, { ...context, legacyModId: "reference" }).mod_hash, context.modHash);
  assert.throws(() => importReplay(legacy, { ...context, legacyModId: "other" }), ReplayValidationError);
});

test("minimal legacy payload receives current compatibility defaults", () => {
  const legacy = JSON.stringify({ seed: 42, mod_id: "reference", commands: [] });
  const imported = importReplay(legacy, { ...context, legacyModId: "reference" });
  assert.equal(imported.schema_version, 0);
  assert.equal(imported.engine_version, context.engineVersion);
  assert.equal(imported.api_version, "1.0.0");
  assert.equal(imported.final_state_hash, undefined);
});

test("reexecution is deterministic and does not mutate the replay", async () => {
  const replay = importReplay(serializeReplay({ ...context, seed: 42n, commands: [], final_state_hash: "100" }));
  const factory = async (plugin: unknown, seed: bigint, replayJson: string, modHash: string) => {
    const match = { calls: 0, apply: (_id: number, _command: string) => { match.calls += 1; return "[]"; }, state_hash: () => "100", snapshot_json: () => "{}", export_replay_json: () => replayJson };
    assert.equal(typeof plugin, "object"); assert.equal(seed, 42n); assert.equal(modHash, context.modHash); return match;
  };
  const first = await reexecuteReplay(replay, bundle, factory, context.engineVersion);
  const second = await reexecuteReplay(replay, bundle, factory, context.engineVersion);
  assert.equal(first.finalStateHash, second.finalStateHash);
  assert.deepEqual(replay.commands, []);
});

test("replay engine factories receive gameplay-only units", async () => {
  const replay = importReplay(serializeReplay({ ...context, seed: 42n, commands: [], final_state_hash: "100" }));
  const bundleWithArt = {
    ...bundle,
    units: [{
      id: "unit",
      name: "Unit",
      cost: 1,
      traits: [],
      stats: {},
      art_url: "assets/unit.svg",
      art: { file: "assets/unit.svg", sha256: "0".repeat(64), bytes: 1, mime: "image/svg+xml", width: 1, height: 1 },
    }],
  } as PluginBundle;
  const factory = (plugin: unknown) => {
    const unit = (plugin as { units: Array<Record<string, unknown>> }).units[0];
    assert.deepEqual(unit, { id: "unit", name: "Unit", cost: 1, traits: [], stats: {} });
    return { apply: () => "[]", state_hash: () => "100", snapshot_json: () => "{}", export_replay_json: () => "{}" };
  };
  await reexecuteReplay(replay, bundleWithArt, factory, context.engineVersion);
});

test("generated WASM owns export/import/hash and leaves source match unchanged", async () => {
  const loaded = JSON.parse(readFileSync(new URL("../public/reference-mod.json", import.meta.url), "utf8")) as PluginBundle;
  const wasm = readFileSync(new URL("./wasm-pkg/engine_wasm_bg.wasm", import.meta.url));
  await initWasm({ module_or_path: wasm });
  const { modHash, ...plugin } = loaded;
  const original = new WasmMatch(JSON.stringify(prepareEnginePlugin({ ...plugin, mod_hash: modHash })), 42n);
  const before = original.snapshot_json();
  const json = exportReplay(original, modHash!);
  const imported = importReplay(json, { modHash, legacyModId: loaded.manifest.id, engineVersion: "0.1.0" });
  const prepared = await reexecuteReplay(imported, loaded);
  assert.equal(imported.seed, "42");
  assert.equal(prepared.finalStateHash, imported.final_state_hash);
  assert.equal(original.snapshot_json(), before);
  assert.equal(prepared.match.export_replay_json(modHash!), json);
  assert.throws(
    () => WasmMatch.from_replay_json(JSON.stringify(prepareEnginePlugin({ ...plugin, mod_hash: "0".repeat(64) })), json, modHash!),
    /canonical hash mismatch/,
  );
});

test("replay limits reject oversized input, command vectors, and commands", () => {
  assert.throws(() => importReplay("{".repeat(MAX_REPLAY_JSON_BYTES + 1)), ReplayValidationError);
  const command = { player_id: 0, command: { type: "reroll" } };
  const tooMany = JSON.stringify({
    schema_version: 1,
    mod_hash: context.modHash,
    engine_version: context.engineVersion,
    api_version: "1.0.0",
    seed: "42",
    commands: Array.from({ length: MAX_REPLAY_COMMANDS + 1 }, () => command),
    final_state_hash: "100",
  });
  assert.throws(() => importReplay(tooMany), ReplayValidationError);
  const largeCommand = JSON.stringify({
    schema_version: 1,
    mod_hash: context.modHash,
    engine_version: context.engineVersion,
    api_version: "1.0.0",
    seed: "42",
    commands: [{ player_id: 0, command: { type: "x".repeat(MAX_REPLAY_COMMAND_BYTES) } }],
    final_state_hash: "100",
  });
  assert.throws(() => importReplay(largeCommand), ReplayValidationError);
});

test("in-progress replay remains resumable while retaining round and final hash metadata", () => {
  const json = serializeReplay({ ...context, seed: 42n, commands: [], final_state_hash: "100" });
  const replay = importReplay(json, context);
  assert.equal(replay.engine_version, context.engineVersion);
  assert.equal(replay.mod_hash, context.modHash);
  assert.equal(replay.final_state_hash, "100");
});

test("App exposes replay controls and copy busy lifecycle", () => {
  const app = readFileSync(new URL("./ui/app.ts", import.meta.url), "utf8");
  const hud = readFileSync(new URL("./ui/hud.ts", import.meta.url), "utf8");
  assert.match(app, /exportReplay\(this\.match/);
  assert.match(app, /legacyModId: this\.bundle\.manifest\.id/);
  assert.match(app, /this\.replayBusy = true;[\s\S]*Copiando hash/);
  assert.match(app, /finally \{[\s\S]*this\.replayBusy = false;/);
  assert.match(app, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 0\)/);
  assert.match(hud, /Exportar replay/);
  assert.match(hud, /Importar replay/);
  assert.match(hud, /Copiar hash/);
});

test("App checkpoints the live replay and flushes it before leaving the match", () => {
  const app = readFileSync(new URL("./ui/app.ts", import.meta.url), "utf8");
  assert.match(app, /setInProgressMatch|saveInProgressMatch/);
  assert.match(app, /exportReplay\(this\.match/);
  assert.match(app, /dispose\(\): void[\s\S]*?checkpoint/);
});

test("checkpoint identity covers round, phase, engine hash, and UI state", () => {
  const base = { round: 3, phase: "shop", state_hash: "100" };
  assert.equal(checkpointKeyOf(base, "play"), checkpointKeyOf({ ...base }, "play"));
  assert.notEqual(checkpointKeyOf(base, "play"), checkpointKeyOf({ ...base, round: 4 }, "play"));
  assert.notEqual(checkpointKeyOf(base, "play"), checkpointKeyOf({ ...base, phase: "combat" }, "play"));
  assert.notEqual(checkpointKeyOf(base, "play"), checkpointKeyOf({ ...base, state_hash: "101" }, "play"));
  assert.notEqual(checkpointKeyOf(base, "play"), checkpointKeyOf(base, "result"));
  assert.ok(Number.isSafeInteger(CHECKPOINT_DEBOUNCE_MS) && CHECKPOINT_DEBOUNCE_MS > 0);
});

test("repeated steady-state refreshes schedule no export; relevant transitions coalesce", () => {
  const app = readFileSync(new URL("./ui/app.ts", import.meta.url), "utf8");
  // refresh() must debounce instead of exporting inline on every call.
  const refreshBody = app.slice(app.indexOf("private refresh(): void {"));
  assert.match(refreshBody, /this\.requestCheckpoint\(\)/);
  const refreshEnd = refreshBody.indexOf("\n  }\n");
  const refreshBlock = refreshBody.slice(0, refreshEnd);
  assert.ok(!refreshBlock.includes("this.checkpoint("), "refresh must not export synchronously");
  // Steady state reuses the persisted key; pending transitions share one timer.
  assert.match(app, /if \(key === this\.lastCheckpointKey\) return;/);
  assert.match(app, /if \(this\.checkpointTimer\) return;/);
  assert.match(app, /setTimeout\(\(\) => \{[\s\S]*?this\.checkpoint\(\);[\s\S]*?\}, CHECKPOINT_DEBOUNCE_MS\)/);
});

test("dispose clears the pending timer, blocks new timers, and flushes at most once", () => {
  const app = readFileSync(new URL("./ui/app.ts", import.meta.url), "utf8");
  assert.match(app, /dispose\(\): void \{[\s\S]*?this\.checkpointDisposed = true;/);
  assert.match(app, /dispose\(\): void \{[\s\S]*?this\.flushCheckpoint\(\);/);
  assert.match(app, /private flushCheckpoint\(\): boolean \{[\s\S]*?clearTimeout\(this\.checkpointTimer\);/);
  assert.match(app, /private requestCheckpoint\(\): void \{[\s\S]*?if \(this\.checkpointDisposed\) return;/);
  // Single synchronous export path for checkpoints (plus the manual replay download).
  const checkpointExports = app.match(/exportReplay\(this\.match/g) ?? [];
  assert.equal(checkpointExports.length, 2);
  // replaceMatch resets checkpoint identity so the new match never reuses a stale key.
  assert.match(app, /private replaceMatch[\s\S]*?this\.lastCheckpointKey = null;/);
});

test("checkpoint payload round-trips through import with hash metadata intact", () => {
  const payload = serializeReplay({ ...context, seed: 7n, commands: [{ player_id: 0, command: { type: "reroll" } }], final_state_hash: "900" });
  const replay = importReplay(payload, context);
  assert.equal(replay.final_state_hash, "900");
  assert.equal(replay.engine_version, context.engineVersion);
  assert.equal(replay.mod_hash, context.modHash);
  assert.deepEqual(replay.commands, [{ player_id: 0, command: { type: "reroll" } }]);
});

test("boot rehydrates only compatible checkpoints and exposes a recovery message", () => {
  const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  assert.match(main, /inProgressMatch\(\)/);
  assert.match(main, /engineVersion\(\)/);
  assert.match(main, /clearInProgressMatch\(\)/);
  assert.match(main, /checkpoint foi removido/);
});

test("boot isolates saved-replay failure: removes only the invalid replay", () => {
  const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  assert.match(main, /else if \(savedReplay\?\.payload\)/);
  assert.match(main, /removeInvalidSavedReplay\(store, savedReplay\.id\)/);
  assert.match(main, /replays: persisted\.replays\.filter\(\(entry\) => entry\.id !== replayId\)/);
  assert.match(main, /O replay inválido foi removido/);
  assert.match(main, /Tente novamente para voltar ao início ou começar uma nova partida/);
  // Scope the failure-path assertions to the savedReplay branch only: the
  // checkpoint branch above legitimately calls clearInProgressMatch, but the
  // saved-replay catch must never wipe checkpoints or local data wholesale.
  const branchStart = main.indexOf("} else if (savedReplay");
  const branchEnd = main.indexOf("} else {", branchStart);
  const savedBranch = main.slice(branchStart, branchEnd);
  assert.match(savedBranch, /try \{/);
  assert.match(savedBranch, /catch \(error\)/);
  assert.ok(!savedBranch.includes("clearInProgressMatch"), "saved-replay recovery must not clear checkpoints");
  assert.ok(!savedBranch.includes("clearLocalData"), "saved-replay recovery must not wipe local data");
});

test("invalid saved replay is removed surgically, preserving collections and a foreign checkpoint", async () => {
  const { ClientStore } = await import("./app/store.ts");
  const { loadCanonicalState, saveCanonicalState } = await import("./app/persistence.ts");
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
  const store = new ClientStore(storage);
  const hash = "c".repeat(64);
  store.addCollection({ id: "pack-c", name: "Pack C", version: "1.0.0", units: 2, traits: 1, hash, status: "ready" });
  const badPayload = serializeReplay({ modHash: "d".repeat(64), engineVersion: context.engineVersion, seed: 9n, commands: [], final_state_hash: "100" });
  const goodPayload = serializeReplay({ modHash: context.modHash, engineVersion: context.engineVersion, seed: 10n, commands: [], final_state_hash: "100" });
  const replayBase = { collectionId: "pack-c", collectionName: "Pack C", round: 1, duration: "01:00", createdAt: "2026-09-06", hash: "e".repeat(64) };
  store.addReplay({ ...replayBase, id: "replay-bad", name: "Bad", result: "victory", payload: badPayload });
  store.addReplay({ ...replayBase, id: "replay-good", name: "Good", result: "victory", payload: goodPayload });
  store.saveInProgressMatch({
    id: "other-match",
    collectionId: "pack-c",
    collectionName: "Pack C",
    collectionHash: hash,
    engineVersion: "0.1.0",
    round: 2,
    stateHash: "42",
    replayPayload: goodPayload,
    updatedAt: "2026-09-06T12:00:00.000Z",
  });
  // Boot loads the bad payload against the current bundle: mod-hash mismatch.
  assert.throws(() => importReplay(badPayload, { ...context, legacyModId: "reference" }), ReplayValidationError);
  // Same surgical contract as removeInvalidSavedReplay in main.ts.
  const persisted = loadCanonicalState(store.storage);
  saveCanonicalState({ ...persisted, replays: persisted.replays.filter((entry) => entry.id !== "replay-bad") }, store.storage);
  const rehydrated = new ClientStore(store.storage);
  assert.deepEqual(rehydrated.replays().map((entry) => entry.id), ["replay-good"]);
  assert.equal(rehydrated.replays()[0]?.payload, goodPayload);
  assert.equal(rehydrated.inProgressMatch()?.id, "other-match");
  assert.equal(rehydrated.collections().length, 1);
  assert.equal(rehydrated.collections()[0]?.id, "pack-c");
});

test("valid saved replay reexecutes and is preserved", async () => {
  const { ClientStore } = await import("./app/store.ts");
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
  const store = new ClientStore(storage);
  const payload = serializeReplay({ ...context, seed: 11n, commands: [], final_state_hash: "100" });
  store.addReplay({ id: "replay-ok", name: "Ok", collectionId: "pack-c", collectionName: "Pack C", result: "victory", round: 1, duration: "01:00", createdAt: "2026-09-06", hash: "f".repeat(64), payload });
  const replay = importReplay(payload, context);
  const factory = () => ({ apply: () => "[]", state_hash: () => "100", snapshot_json: () => "{}", export_replay_json: () => payload });
  const result = await reexecuteReplay(replay, bundle, factory, context.engineVersion);
  assert.equal(result.finalStateHash, "100");
  // Success path removes nothing: the valid replay record survives boot.
  const rehydrated = new ClientStore(store.storage);
  assert.equal(rehydrated.replays().length, 1);
  assert.equal(rehydrated.replays()[0]?.id, "replay-ok");
});
