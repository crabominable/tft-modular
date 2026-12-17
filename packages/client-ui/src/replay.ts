import { engineVersion, prepareEnginePlugin } from "./bridge.ts";
import { WasmMatch } from "./wasm-pkg/engine_wasm.js";
import type { PluginBundle, ReplayCommand, ReplayDocument } from "./types.ts";

export const REPLAY_SCHEMA_VERSION = 1;
export const REPLAY_EIGHT_PLAYER_SCHEMA_VERSION = 2;
export const REPLAY_API_VERSION = "1.0.0";
const U64_MAX = "18446744073709551615";
/** Keep these limits aligned with engine_core::replay. */
export const MAX_REPLAY_JSON_BYTES = 1024 * 1024;
export const MAX_REPLAY_COMMANDS = 4096;
export const MAX_REPLAY_COMMAND_BYTES = 16 * 1024;

export type ReplayMatchMode = NonNullable<ReplayDocument["match_mode"]>;
export type ReplayExportInput = { modHash: string; engineVersion: string; apiVersion?: string; match_mode?: ReplayMatchMode; seed: bigint | string; commands: ReplayCommand[]; final_state_hash: string; created_at?: string };
export type ReplayValidationContext = { modHash?: string; legacyModId?: string; engineVersion?: string; apiVersion?: string };

export class ReplayValidationError extends Error {
  constructor(message: string) { super(`ReplayValidation: ${message}`); this.name = "ReplayValidationError"; }
}

export type ReplayMatch = {
  apply: (playerId: number, commandJson: string) => string;
  state_hash: () => string;
  snapshot_json: () => string;
  export_replay_json: (modHash: string) => string;
};
export type ReplayMatchFactory = (plugin: Omit<PluginBundle, "modHash">, seed: bigint, replayJson: string, expectedModHash: string) => Promise<ReplayMatch> | ReplayMatch;
type WasmReplayClass = typeof WasmMatch & { from_replay_json: (pluginJson: string, replayJson: string, expectedModHash: string) => WasmMatch };

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function fail(message: string): never { throw new ReplayValidationError(message); }
function isCanonicalModHash(value: string): boolean { return /^[0-9a-fA-F]{64}$/.test(value); }
function decimalU64(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) fail(`${field} must be a decimal u64 string`);
  const normalized = value.replace(/^0+(?=\d)/, "");
  if (normalized.length > U64_MAX.length || (normalized.length === U64_MAX.length && normalized > U64_MAX)) fail(`${field} must be a decimal u64 string`);
  return normalized;
}
function stringField(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0) fail(`${field} must be a non-empty string`); return value; }
function jsonByteLength(value: string): number { return new TextEncoder().encode(value).byteLength; }

/** JSON.parse accepts duplicate object keys with last-write-wins semantics.
 * Replay metadata is security-sensitive, so reject duplicate keys (including
 * the legacy modId/mod_id aliases) before the decoded object is trusted. */
function assertNoDuplicateKeys(json: string): void {
  let index = 0;
  const whitespace = () => { while (index < json.length && /\s/.test(json[index]!)) index++; };
  const string = (): string => {
    const start = index++;
    let escaped = false;
    while (index < json.length) {
      const char = json[index++]!;
      if (escaped) { escaped = false; continue; }
      if (char === "\\") { escaped = true; continue; }
      if (char === '"') return JSON.parse(json.slice(start, index)) as string;
    }
    fail("invalid JSON string");
  };
  const value = (): void => {
    whitespace();
    const token = json[index];
    if (token === '"') { string(); return; }
    if (token === "{") {
      index++;
      whitespace();
      const keys = new Set<string>();
      if (json[index] === "}") { index++; return; }
      while (index < json.length) {
        whitespace();
        const key = string();
        const normalized = key === "modId" ? "mod_id" : key;
        if (keys.has(normalized)) fail(`duplicate replay field '${key}'`);
        keys.add(normalized);
        whitespace(); index++; // colon (syntax was already checked by JSON.parse)
        value();
        whitespace();
        if (json[index] === "}") { index++; return; }
        index++; // comma
      }
      fail("invalid JSON object");
    }
    if (token === "[") {
      index++;
      whitespace();
      if (json[index] === "]") { index++; return; }
      while (index < json.length) {
        value();
        whitespace();
        if (json[index] === "]") { index++; return; }
        index++; // comma
      }
      fail("invalid JSON array");
    }
    while (index < json.length && !/[\s,\]}]/.test(json[index]!)) index++;
  };
  value();
  whitespace();
  if (index !== json.length) fail("trailing replay data is not allowed");
}

function assertReplayDocumentSize(value: ReplayDocument): void {
  if (jsonByteLength(JSON.stringify(value)) > MAX_REPLAY_JSON_BYTES) fail(`replay JSON exceeds ${MAX_REPLAY_JSON_BYTES} bytes`);
}
function validateCommands(value: unknown, matchMode: ReplayMatchMode): ReplayCommand[] {
  if (!Array.isArray(value)) fail("commands must be an array");
  if (value.length > MAX_REPLAY_COMMANDS) fail(`commands exceeds ${MAX_REPLAY_COMMANDS} entries`);
  const maxPlayerId = matchMode === "two_human" ? 1 : matchMode === "eight_player_public" ? 7 : 0;
  return value.map((entry, index) => {
    if (!isRecord(entry)) fail(`commands[${index}] must be an object`);
    if (typeof entry.player_id !== "number" || !Number.isInteger(entry.player_id) || entry.player_id < 0 || entry.player_id > maxPlayerId) fail(`commands[${index}].player_id must be an integer from 0 to ${maxPlayerId} for ${matchMode.replaceAll("_", "-")} matches`);
    if (!isRecord(entry.command)) fail(`commands[${index}].command must be an object`);
    if (jsonByteLength(JSON.stringify(entry.command)) > MAX_REPLAY_COMMAND_BYTES) fail(`commands[${index}] exceeds ${MAX_REPLAY_COMMAND_BYTES} bytes`);
    return { player_id: entry.player_id, command: entry.command };
  });
}

export function validateReplay(value: unknown, context: ReplayValidationContext = {}): ReplayDocument {
  if (!isRecord(value)) fail("root must be an object");
  const schemaVersion = value.schema_version;
  if (schemaVersion !== 0 && schemaVersion !== REPLAY_SCHEMA_VERSION && schemaVersion !== REPLAY_EIGHT_PLAYER_SCHEMA_VERSION) fail(`unsupported schema version: ${String(schemaVersion)}`);
  const matchMode = value.match_mode ?? "local";
  if (matchMode !== "local" && matchMode !== "two_human" && matchMode !== "eight_player_local" && matchMode !== "eight_player_public") fail("match_mode is unsupported");
  const eightPlayerMode = matchMode === "eight_player_local" || matchMode === "eight_player_public";
  if (eightPlayerMode && schemaVersion !== REPLAY_EIGHT_PLAYER_SCHEMA_VERSION) fail("eight-player match modes require schema version 2");
  if (schemaVersion === REPLAY_EIGHT_PLAYER_SCHEMA_VERSION && !eightPlayerMode) fail("schema version 2 requires an eight-player match mode");
  const modHash = stringField(value.mod_hash, "mod_hash");
  if (schemaVersion !== 0 && !isCanonicalModHash(modHash)) fail("mod_hash must be a 64-character SHA-256 hex string");
  const canonicalModHash = schemaVersion !== 0 ? modHash.toLowerCase() : modHash;
  const replay: ReplayDocument = { schema_version: schemaVersion, ...(value.match_mode === undefined ? {} : { match_mode: matchMode }), mod_hash: canonicalModHash, engine_version: stringField(value.engine_version, "engine_version"), api_version: stringField(value.api_version, "api_version"), seed: decimalU64(value.seed, "seed"), commands: validateCommands(value.commands, matchMode) };
  if (schemaVersion !== 0) {
    replay.final_state_hash = decimalU64(value.final_state_hash, "final_state_hash");
  } else if (value.final_state_hash !== undefined) {
    replay.final_state_hash = decimalU64(value.final_state_hash, "final_state_hash");
  }
  if (value.created_at !== undefined) replay.created_at = stringField(value.created_at, "created_at");
  if (replay.api_version !== (context.apiVersion ?? REPLAY_API_VERSION)) fail(`incompatible API version: ${replay.api_version}`);
  if (context.engineVersion !== undefined && replay.engine_version !== context.engineVersion) fail(`incompatible engine version: ${replay.engine_version}`);
  if (context.modHash !== undefined) {
    if (!isCanonicalModHash(context.modHash)) fail("loaded bundle mod_hash must be a 64-character SHA-256 hex string");
    if (replay.mod_hash !== context.modHash.toLowerCase()) fail(`mod hash mismatch: expected ${context.modHash}, got ${replay.mod_hash}`);
  }
  assertReplayDocumentSize(replay);
  return replay;
}

export function serializeReplay(input: ReplayExportInput): string {
  const matchMode = input.match_mode ?? "local";
  const eightPlayerMode = matchMode === "eight_player_local" || matchMode === "eight_player_public";
  const json = JSON.stringify(validateReplay({ schema_version: eightPlayerMode ? REPLAY_EIGHT_PLAYER_SCHEMA_VERSION : REPLAY_SCHEMA_VERSION, ...(matchMode === "local" ? {} : { match_mode: matchMode }), mod_hash: input.modHash, engine_version: input.engineVersion, api_version: input.apiVersion ?? REPLAY_API_VERSION, seed: input.seed.toString(), commands: input.commands, final_state_hash: input.final_state_hash, ...(input.created_at === undefined ? {} : { created_at: input.created_at }) }), null, 2);
  if (jsonByteLength(json) > MAX_REPLAY_JSON_BYTES) fail(`replay JSON exceeds ${MAX_REPLAY_JSON_BYTES} bytes`);
  return json;
}

export function exportReplay(match: Pick<ReplayMatch, "export_replay_json">, modHash: string): string { return match.export_replay_json(modHash); }

export function importReplay(json: string, context: ReplayValidationContext = {}): ReplayDocument {
  if (jsonByteLength(json) > MAX_REPLAY_JSON_BYTES) fail(`replay JSON exceeds ${MAX_REPLAY_JSON_BYTES} bytes`);
  let value: unknown;
  try { value = JSON.parse(json) as unknown; } catch (error) { fail(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  assertNoDuplicateKeys(json);
  if (isRecord(value)) {
    const allowed = new Set(["schema_version", "match_mode", "mod_hash", "mod_id", "modId", "engine_version", "api_version", "seed", "commands", "final_state_hash", "created_at"]);
    for (const key of Object.keys(value)) if (!allowed.has(key)) fail(`unknown replay field '${key}'`);
  }
  const legacyId = isRecord(value)
    ? (typeof value.mod_id === "string" ? value.mod_id : typeof value.modId === "string" ? value.modId : undefined)
    : undefined;
  if (isRecord(value) && value.mod_hash === undefined && legacyId !== undefined) {
    if (!context.modHash || context.legacyModId !== legacyId) fail("legacy mod_id does not match the loaded bundle");
    if (typeof value.seed !== "number" || !Number.isSafeInteger(value.seed) || value.seed < 0) {
      fail("legacy seed must be a safe non-negative integer");
    }
    value = {
      ...value,
      schema_version: 0,
      mod_hash: context.modHash,
      engine_version: value.engine_version ?? context.engineVersion,
      api_version: value.api_version ?? context.apiVersion ?? REPLAY_API_VERSION,
      seed: String(value.seed),
    };
  }
  return validateReplay(value, context);
}

function defaultReplayFactory(plugin: Omit<PluginBundle, "modHash">, _seed: bigint, replayJson: string, expectedModHash: string): ReplayMatch {
  return (WasmMatch as WasmReplayClass).from_replay_json(JSON.stringify({ ...plugin, mod_hash: expectedModHash }), replayJson, expectedModHash);
}

export async function reexecuteReplay(replay: ReplayDocument, bundle: PluginBundle, factory: ReplayMatchFactory = defaultReplayFactory, currentEngineVersion?: string): Promise<{ match: ReplayMatch; finalStateHash: string }> {
  if (!bundle.modHash) fail("loaded bundle has no mod hash");
  const validated = validateReplay(replay, { engineVersion: currentEngineVersion ?? await engineVersion(), modHash: bundle.modHash });
  const { modHash: _modHash, ...plugin } = bundle;
  const replayPlugin = prepareEnginePlugin({ ...plugin, mod_hash: validated.mod_hash }) as Omit<PluginBundle, "modHash">;
  const match = await factory(replayPlugin, BigInt(validated.seed), JSON.stringify(validated), validated.mod_hash);
  const finalStateHash = decimalU64(match.state_hash(), "state_hash");
  if (validated.final_state_hash !== undefined && finalStateHash !== validated.final_state_hash) fail(`final state hash mismatch: expected ${validated.final_state_hash}, got ${finalStateHash}`);
  return { match, finalStateHash };
}
