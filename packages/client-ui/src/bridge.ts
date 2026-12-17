import init, { WasmMatch, wasm_engine_version } from "./wasm-pkg/engine_wasm.js";
import type { KnownCombatEvent, MatchSnapshot, ParsedCombatEvent } from "./types.ts";

let initPromise: Promise<void> | null = null;

async function ensureInit(): Promise<void> {
  if (!initPromise) {
    initPromise = init().then(() => undefined);
  }
  await initPromise;
}

/** Fixed seed for QA / deterministic manual testing. */
export const QA_SEED = 42n;

/** Strip client-only asset metadata before a plugin bundle crosses into WASM. */
export function prepareEnginePlugin(pluginBundle: unknown): unknown {
  if (!isRecord(pluginBundle) || !Array.isArray(pluginBundle.units)) return pluginBundle;
  return {
    ...pluginBundle,
    units: pluginBundle.units.map((unit) => {
      if (!isRecord(unit)) return unit;
      const { art_url: _artUrl, art: _art, sprite: _sprite, ...engineUnit } = unit;
      return engineUnit;
    }),
  };
}

export class ModHashContractError extends Error {
  constructor(message: string) {
    super(`ModHashContract: ${message}`);
    this.name = "ModHashContractError";
  }
}

/** Normalize a canonical SHA-256 pack identity to lowercase hex. */
export function normalizeModHash(modHash: unknown): string {
  if (typeof modHash !== "string" || modHash.length === 0) {
    throw new ModHashContractError("modHash is required (canonical 64-character SHA-256 hex string)");
  }
  if (modHash.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(modHash)) {
    throw new ModHashContractError("modHash must be a 64-character SHA-256 hex string");
  }
  return modHash.toLowerCase();
}

export async function createMatch(
  pluginBundle: unknown,
  seed: bigint | number = QA_SEED,
  modHash?: string,
): Promise<WasmMatch> {
  const canonical = normalizeModHash(modHash);
  await ensureInit();
  const seedBig = typeof seed === "bigint" ? seed : BigInt(seed);
  const engineBundle = prepareEnginePlugin(pluginBundle);
  const enginePlugin = { ...(engineBundle as Record<string, unknown>), mod_hash: canonical };
  return new WasmMatch(JSON.stringify(enginePlugin), seedBig);
}

/** Create the local practice variant with one human and seven deterministic AIs. */
export async function createEightPlayerMatch(
  pluginBundle: unknown,
  seed: bigint | number = QA_SEED,
  modHash?: string,
): Promise<WasmMatch> {
  const canonical = normalizeModHash(modHash);
  await ensureInit();
  const seedBig = typeof seed === "bigint" ? seed : BigInt(seed);
  const engineBundle = prepareEnginePlugin(pluginBundle);
  const enginePlugin = { ...(engineBundle as Record<string, unknown>), mod_hash: canonical };
  return WasmMatch.new_eight_player(JSON.stringify(enginePlugin), seedBig);
}

export async function engineVersion(): Promise<string> {
  await ensureInit();
  return wasm_engine_version();
}

export class SnapshotContractError extends Error {
  constructor(message: string) {
    super(`SnapshotContract: ${message}`);
    this.name = "SnapshotContractError";
  }
}

const COMBAT_EFFECT_TYPES = new Set(["DAMAGE", "HEAL", "SHIELD", "STUN", "STAT_MOD"]);
const U32_MAX = 4_294_967_295;
const I32_MIN = -2_147_483_648;
const I32_MAX = 2_147_483_647;
const U64_MAX_DECIMAL = "18446744073709551615";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(path: string, expected: string): never {
  throw new SnapshotContractError(`MatchSnapshot.${path} must be ${expected}`);
}

function integerAt(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    invalid(path, "an integer");
  }
  if (value < minimum || value > maximum) {
    invalid(path, `an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== "string") invalid(path, "a string");
  return value;
}

function booleanAt(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") invalid(path, "a boolean");
  return value;
}

function validateStateHash(value: unknown): string | number {
  if (typeof value === "string") {
    if (!/^[0-9]+$/.test(value)) {
      invalid("state_hash", "a decimal u64 string");
    }
    const normalized = value.replace(/^0+(?=\d)/, "");
    if (normalized.length > U64_MAX_DECIMAL.length ||
        (normalized.length === U64_MAX_DECIMAL.length && normalized > U64_MAX_DECIMAL)) {
      invalid("state_hash", "a decimal u64 string");
    }
    return value;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid("state_hash", "a decimal u64 string or a safe non-negative integer");
  }
  return value;
}

function validateShopOffer(value: unknown, path: string): void {
  if (!isRecord(value)) invalid(path, "an object or null");
  stringAt(value.def_id, `${path}.def_id`);
  integerAt(value.cost, `${path}.cost`, 0, 255);
}

function validateOwnedUnit(value: unknown, path: string): void {
  if (!isRecord(value)) invalid(path, "an object");
  integerAt(value.instance_id, `${path}.instance_id`, 0, U32_MAX);
  stringAt(value.def_id, `${path}.def_id`);
  integerAt(value.cost, `${path}.cost`, 0, 255);
  if (Object.hasOwn(value, "star")) integerAt(value.star, `${path}.star`, 1, 3);
}

function validateBoardUnit(value: unknown, path: string): void {
  if (!isRecord(value)) invalid(path, "an object");
  integerAt(value.instance_id, `${path}.instance_id`, 0, U32_MAX);
  stringAt(value.def_id, `${path}.def_id`);
  integerAt(value.cost, `${path}.cost`, 0, 255);
  if (Object.hasOwn(value, "star")) integerAt(value.star, `${path}.star`, 1, 3);
  if (!Array.isArray(value.cell) || value.cell.length !== 2) invalid(`${path}.cell`, "a two-number tuple");
  integerAt(value.cell[0], `${path}.cell[0]`, 0, 3);
  integerAt(value.cell[1], `${path}.cell[1]`, 0, 1);
}

function validatePlayer(value: unknown, index: number): void {
  const path = `players[${index}]`;
  if (!isRecord(value)) invalid(path, "an object");
  integerAt(value.player_id, `${path}.player_id`, 0, 255);
  integerAt(value.hp, `${path}.hp`, I32_MIN, I32_MAX);
  integerAt(value.gold, `${path}.gold`, I32_MIN, I32_MAX);
  integerAt(value.xp, `${path}.xp`, 0, U32_MAX);
  integerAt(value.level, `${path}.level`, 0, 255);
  booleanAt(value.shop_ready, `${path}.shop_ready`);

  if (!Array.isArray(value.shop)) invalid(`${path}.shop`, "an array");
  for (const [slot, offer] of value.shop.entries()) {
    if (offer !== null) validateShopOffer(offer, `${path}.shop[${slot}]`);
  }
  if (!Array.isArray(value.bench)) invalid(`${path}.bench`, "an array");
  for (const [unit, entry] of value.bench.entries()) {
    validateOwnedUnit(entry, `${path}.bench[${unit}]`);
  }
  if (!Array.isArray(value.board)) invalid(`${path}.board`, "an array");
  for (const [unit, entry] of value.board.entries()) {
    validateBoardUnit(entry, `${path}.board[${unit}]`);
  }
}

function validateCombatEvent(value: unknown, index: number): ParsedCombatEvent {
  const path = `combat_events[${index}]`;
  if (!isRecord(value)) invalid(path, "an object");

  integerAt(value.sequence, `${path}.sequence`, 0, U32_MAX);
  integerAt(value.tick, `${path}.tick`, 0, U32_MAX);
  integerAt(value.source, `${path}.source (actor)`, 0, U32_MAX);
  integerAt(value.target, `${path}.target`, 0, U32_MAX);
  integerAt(value.amount, `${path}.amount`, I32_MIN, I32_MAX);
  integerAt(value.remaining_hp, `${path}.remaining_hp`, I32_MIN, I32_MAX);
  integerAt(value.remaining_shield, `${path}.remaining_shield`, 0, I32_MAX);

  if (typeof value.effect_type !== "string" || value.effect_type.length === 0) {
    invalid(`${path}.effect_type`, "a non-empty string");
  }
  return value as ParsedCombatEvent;
}

/** Parse and minimally validate one engine-owned MatchSnapshot JSON payload. */
export function parseMatchSnapshot(json: string): MatchSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SnapshotContractError(`invalid JSON (${detail})`);
  }
  if (!isRecord(value)) invalid("root", "an object");

  if (value.phase !== "shop" && value.phase !== "combat" && value.phase !== "match_end") {
    invalid("phase", "one of shop, combat, or match_end");
  }
  integerAt(value.round, "round", 0, U32_MAX);
  validateStateHash(value.state_hash);
  if (!Object.hasOwn(value, "winner_player")) {
    throw new SnapshotContractError("MatchSnapshot.winner_player is required and must be null or a valid player id");
  }
  if (value.winner_player !== null) {
    integerAt(value.winner_player, "winner_player", 0, 255);
  }
  if (!Array.isArray(value.players)) invalid("players", "an array");
  for (const [index, player] of value.players.entries()) validatePlayer(player, index);
  const hasProfileId = Object.hasOwn(value, "rule_profile_id");
  const hasProfileDigest = Object.hasOwn(value, "rule_profile_digest");
  if (hasProfileId !== hasProfileDigest) {
    invalid("rule_profile_id", "rule_profile_id and rule_profile_digest together");
  }
  if (hasProfileId) {
    if (
      typeof value.rule_profile_id !== "string"
      || !/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/.test(value.rule_profile_id)
    ) {
      invalid("rule_profile_id", "a valid stable rule profile id");
    }
    if (typeof value.rule_profile_digest !== "string" || !/^[a-f\d]{64}$/i.test(value.rule_profile_digest)) {
      invalid("rule_profile_digest", "a 64-character SHA-256 digest");
    }
  }
  if (Object.hasOwn(value, "scheduled_pairings")) {
    if (value.players.length !== 8) invalid("players", "eight seats when scheduled pairings are present");
    const playerIds = new Set<number>();
    for (const [index, player] of value.players.entries()) {
      if (!isRecord(player)) invalid(`players[${index}]`, "a player object");
      integerAt(player.player_id, `players[${index}].player_id`, 0, 7);
      if (playerIds.has(player.player_id as number)) invalid(`players[${index}].player_id`, "a unique seat id");
      playerIds.add(player.player_id as number);
    }
    if (!Array.isArray(value.scheduled_pairings) || value.scheduled_pairings.length !== 4) {
      invalid("scheduled_pairings", "four two-seat pairings");
    }
    const pairedSeats = new Set<number>();
    for (const [index, pairing] of value.scheduled_pairings.entries()) {
      if (!Array.isArray(pairing) || pairing.length !== 2) invalid(`scheduled_pairings[${index}]`, "a two-seat tuple");
      for (const [side, seat] of pairing.entries()) {
        integerAt(seat, `scheduled_pairings[${index}][${side}]`, 0, 7);
        if (pairedSeats.has(seat)) invalid(`scheduled_pairings[${index}][${side}]`, "a seat not used by another pairing");
        pairedSeats.add(seat);
      }
      if (pairing[0] === pairing[1]) invalid(`scheduled_pairings[${index}]`, "two distinct seats");
    }
  }

  if (Object.hasOwn(value, "combat_events")) {
    if (!Array.isArray(value.combat_events)) invalid("combat_events", "an array");
    for (const [index, event] of value.combat_events.entries()) validateCombatEvent(event, index);
  }

  if (Object.hasOwn(value, "last_combat_result")) {
    if (value.last_combat_result !== null && !isRecord(value.last_combat_result)) {
      invalid("last_combat_result", "an object or null");
      }
      if (value.last_combat_result !== null) {
      if (!Object.hasOwn(value.last_combat_result, "winner_player")) {
        invalid("last_combat_result.winner_player", "null or a valid player id");
      }
      if (value.last_combat_result.winner_player !== null) {
        integerAt(value.last_combat_result.winner_player, "last_combat_result.winner_player", 0, 7);
      }
      if (Object.hasOwn(value.last_combat_result, "pairings")) {
        const expectedEightPlayer = Object.hasOwn(value, "scheduled_pairings");
        const pairingCount = expectedEightPlayer ? 4 : 0;
        if (!Array.isArray(value.last_combat_result.pairings) || value.last_combat_result.pairings.length !== pairingCount) {
          invalid("last_combat_result.pairings", `${pairingCount} pairing results for this match format`);
        }
        for (const [index, pairing] of value.last_combat_result.pairings.entries()) {
          const path = `last_combat_result.pairings[${index}]`;
          if (!isRecord(pairing)) invalid(path, "an object");
          integerAt(pairing.pairing_index, `${path}.pairing_index`, 0, 3);
          integerAt(pairing.player_a, `${path}.player_a`, 0, 7);
          integerAt(pairing.player_b, `${path}.player_b`, 0, 7);
          if (pairing.winner_player !== null) integerAt(pairing.winner_player, `${path}.winner_player`, 0, 7);
          integerAt(pairing.living_a, `${path}.living_a`, 0, 255);
          integerAt(pairing.living_b, `${path}.living_b`, 0, 255);
          booleanAt(pairing.ghost_opponent, `${path}.ghost_opponent`);
        }
      }
    }
  }

  // Keep the core object and all unknown fields intact, including a missing
  // serde-defaulted combat_events field from a legacy snapshot.
  return value as MatchSnapshot;
}

export function isKnownCombatEvent(event: ParsedCombatEvent): event is KnownCombatEvent {
  return COMBAT_EFFECT_TYPES.has(event.effect_type);
}

export type SnapshotSource = Pick<WasmMatch, "snapshot_json">;

/** Read one snapshot from WASM and parse the returned core JSON exactly once. */
export function readSnapshot(match: SnapshotSource): MatchSnapshot {
  return parseMatchSnapshot(match.snapshot_json());
}

export type { WasmMatch };
