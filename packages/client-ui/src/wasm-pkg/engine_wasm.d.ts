/* tslint:disable */
/* eslint-disable */

/**
 * WASM-facing match handle. Plugin and commands cross the boundary as JSON strings.
 */
export class WasmMatch {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Apply a player command (JSON). Returns serialized `Vec<Event>`.
     */
    apply(player_id: number, command_json: string): string;
    /**
     * Export the exact applied command log through the engine replay contract.
     */
    export_replay_json(mod_hash: string): string;
    /**
     * Construct a match only after the engine validates and executes the
     * envelope once. The host must pre-validate the canonical SHA-256 pack
     * hash and include it as `plugin_json.mod_hash`; this boundary requires
     * equality with `expected_mod_hash`.
     */
    static from_replay_json(plugin_json: string, replay_json: string, expected_mod_hash: string): WasmMatch;
    /**
     * True when this handle uses the eight-seat battle royale ruleset.
     */
    is_eight_player(): boolean;
    /**
     * Create a match from a plugin bundle JSON and seed.
     *
     * Expected plugin shape:
     * `{ "manifest": {...}, "units": [...], "traits": [...], "abilities": [...],
     *    "mod_hash": "<canonical SHA-256>" }`
     *
     * `mod_hash` is required: the bundle is validated by the checked engine
     * constructor (which verifies the canonical hash) before any match
     * exists, and the identity is bound to this handle for replay export.
     */
    constructor(plugin_json: string, seed: bigint);
    /**
     * Create a local eight-player match with the caller on seat 0 and seven AIs.
     */
    static new_eight_player(plugin_json: string, seed: bigint): WasmMatch;
    /**
     * Original deterministic match seed as a JavaScript BigInt.
     */
    seed(): bigint;
    /**
     * Full match snapshot as JSON (`MatchSnapshot`).
     */
    snapshot_json(): string;
    /**
     * Deterministic state hash as an unsigned decimal string, matching
     * `MatchSnapshot.state_hash`.
     */
    state_hash(): string;
}

export function wasm_engine_version(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_wasmmatch_free: (a: number, b: number) => void;
    readonly wasm_engine_version: () => [number, number];
    readonly wasmmatch_apply: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmmatch_export_replay_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmmatch_from_replay_json: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly wasmmatch_is_eight_player: (a: number) => number;
    readonly wasmmatch_new: (a: number, b: number, c: bigint) => [number, number, number];
    readonly wasmmatch_new_eight_player: (a: number, b: number, c: bigint) => [number, number, number];
    readonly wasmmatch_seed: (a: number) => bigint;
    readonly wasmmatch_snapshot_json: (a: number) => [number, number, number, number];
    readonly wasmmatch_state_hash: (a: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
