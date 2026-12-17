/** Versioned local product metadata. Rules and executable pack code are never persisted here. */

export const STORAGE_KEY = "tft-modular.app.v1";
const CURRENT_VERSION = 1;

export type Profile = {
  id: string;
  displayName: string;
  avatarSeed: string;
  createdAt: string;
};

export type AppSettings = {
  language: "pt-BR";
  scale: "compact" | "comfortable" | "large";
  contrast: "default" | "high";
  reducedMotion: boolean;
  audio: boolean;
};

export type CollectionRecord = {
  modHash: string;
  name: string;
  version: string;
  source: "builtin" | "file" | "url" | "created" | "server";
  unitCount: number;
  traitCount: number;
  favorite: boolean;
  installedAt: string;
};

export type RecentMatch = {
  id: string;
  modHash: string;
  result: "victory" | "defeat" | "draw" | "unfinished";
  updatedAt: string;
};

export type AppState = {
  version: 1;
  profile: Profile;
  settings: AppSettings;
  collections: CollectionRecord[];
  recentMatches: RecentMatch[];
  onboardingCompleted: boolean;
  selectedCollectionHash: string | null;
};

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function defaultSettings(): AppSettings {
  return { language: "pt-BR", scale: "comfortable", contrast: "default", reducedMotion: false, audio: true };
}

function defaultProfile(): Profile {
  return { id: "local", displayName: "Jogador", avatarSeed: "tft-local", createdAt: "2026-01-01T00:00:00.000Z" };
}

export function defaultAppState(): AppState {
  return {
    version: CURRENT_VERSION,
    profile: defaultProfile(),
    settings: defaultSettings(),
    collections: [],
    recentMatches: [],
    onboardingCompleted: false,
    selectedCollectionHash: null,
  };
}

function memoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function resolveStorage(storage?: StorageLike): StorageLike {
  if (storage) return storage;
  try {
    if (typeof localStorage !== "undefined") return localStorage as unknown as StorageLike;
  } catch {
    /* fall through to memory */
  }
  return memoryStorage();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function sanitizeProfile(value: unknown): Profile {
  const fallback = defaultProfile();
  if (!isRecord(value)) return fallback;
  return {
    id: asString(value.id, fallback.id),
    displayName: asString(value.displayName, fallback.displayName),
    avatarSeed: asString(value.avatarSeed, fallback.avatarSeed),
    createdAt: asString(value.createdAt, fallback.createdAt),
  };
}

function sanitizeSettings(value: unknown): AppSettings {
  const fallback = defaultSettings();
  if (!isRecord(value)) return fallback;
  const scale = value.scale === "compact" || value.scale === "comfortable" || value.scale === "large" ? value.scale : fallback.scale;
  const contrast = value.contrast === "default" || value.contrast === "high" ? value.contrast : fallback.contrast;
  return {
    language: "pt-BR",
    scale,
    contrast,
    reducedMotion: typeof value.reducedMotion === "boolean" ? value.reducedMotion : fallback.reducedMotion,
    audio: typeof value.audio === "boolean" ? value.audio : fallback.audio,
  };
}

function isValidCollection(value: unknown): value is CollectionRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.modHash === "string" &&
    value.modHash.length > 0 &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.version === "string" &&
    (value.source === "builtin" || value.source === "file" || value.source === "url" || value.source === "created" || value.source === "server") &&
    typeof value.unitCount === "number" &&
    Number.isFinite(value.unitCount) &&
    typeof value.traitCount === "number" &&
    Number.isFinite(value.traitCount) &&
    typeof value.favorite === "boolean" &&
    typeof value.installedAt === "string"
  );
}

function isValidRecentMatch(value: unknown): value is RecentMatch {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.modHash === "string" &&
    value.modHash.length > 0 &&
    (value.result === "victory" || value.result === "defeat" || value.result === "draw" || value.result === "unfinished") &&
    typeof value.updatedAt === "string"
  );
}

/** Load the persisted state. Invalid or corrupt storage returns defaults and never throws. */
export function loadAppState(storage?: StorageLike): AppState {
  const fallback = defaultAppState();
  try {
    const raw = resolveStorage(storage).getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== CURRENT_VERSION) return fallback;
    const collections = Array.isArray(parsed.collections) ? parsed.collections.filter(isValidCollection) : [];
    const recentMatches = Array.isArray(parsed.recentMatches) ? parsed.recentMatches.filter(isValidRecentMatch) : [];
    const selected =
      typeof parsed.selectedCollectionHash === "string" && collections.some((c) => c.modHash === parsed.selectedCollectionHash)
        ? (parsed.selectedCollectionHash as string)
        : null;
    return {
      version: CURRENT_VERSION,
      profile: sanitizeProfile(parsed.profile),
      settings: sanitizeSettings(parsed.settings),
      collections,
      recentMatches,
      onboardingCompleted: parsed.onboardingCompleted === true,
      selectedCollectionHash: selected,
    };
  } catch {
    return fallback;
  }
}

/** Persist the state. Never throws: storage failures are silently ignored (local-first best effort). */
export function saveAppState(state: AppState, storage?: StorageLike): void {
  try {
    resolveStorage(storage).setItem(STORAGE_KEY, JSON.stringify({ ...state, version: CURRENT_VERSION }));
  } catch {
    /* best effort */
  }
}

/** Reset storage to defaults and return the fresh state. Never throws. */
export function clearAppData(storage?: StorageLike): AppState {
  const fresh = defaultAppState();
  try {
    const target = resolveStorage(storage);
    try {
      target.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
    saveAppState(fresh, target);
  } catch {
    /* ignore */
  }
  return fresh;
}

/**
 * Insert or replace a collection record by modHash. Always returns a new
 * state object; the input is never mutated.
 */
export function upsertCollection(state: AppState, record: CollectionRecord): AppState {
  const index = state.collections.findIndex((entry) => entry.modHash === record.modHash);
  const collections =
    index === -1
      ? [...state.collections, record]
      : state.collections.map((entry, position) => (position === index ? record : entry));
  return { ...state, collections };
}

/** Flip the favorite flag of one collection. Unknown hashes leave state untouched. */
export function toggleCollectionFavorite(state: AppState, modHash: string): AppState {
  if (!state.collections.some((entry) => entry.modHash === modHash)) return state;
  return {
    ...state,
    collections: state.collections.map((entry) =>
      entry.modHash === modHash ? { ...entry, favorite: !entry.favorite } : entry,
    ),
  };
}

/**
 * Select the active collection. A null or unknown hash clears the selection
 * so the Home empty state renders instead of a stale pack.
 */
export function selectCollection(state: AppState, modHash: string | null): AppState {
  if (modHash !== null && !state.collections.some((entry) => entry.modHash === modHash)) {
    return { ...state, selectedCollectionHash: null };
  }
  return { ...state, selectedCollectionHash: modHash };
}

/**
 * Apply settings to the document root so Interface/Acessibilidade/Áudio
 * choices take effect immediately: scale + contrast classes, reduced-motion
 * class, and a data attribute for audio.
 */
export function applySettingsToRoot(settings: AppSettings, root?: HTMLElement): void {
  try {
    const element = root ?? (typeof document !== "undefined" ? document.documentElement : undefined);
    if (!element) return;
    element.classList.toggle("scale-compact", settings.scale === "compact");
    element.classList.toggle("scale-comfortable", settings.scale === "comfortable");
    element.classList.toggle("scale-large", settings.scale === "large");
    element.classList.toggle("high-contrast", settings.contrast === "high");
    element.classList.toggle("reduced-motion", settings.reducedMotion);
    element.setAttribute("data-audio", settings.audio ? "on" : "off");
    element.setAttribute("data-scale", settings.scale);
  } catch {
    /* never throw from a styling side effect */
  }
}

/* ------------------------------------------------------------------ */
/* Canonical schema v2: safe migration over both legacy keys.           */
/*                                                                      */
/* Reads `tft-modular.app.v1` and `tft-modular:client` without ever     */
/* deleting or rewriting them. Invalid records are dropped one by one   */
/* while valid siblings are preserved. Never throws.                    */
/* ------------------------------------------------------------------ */

export const CANONICAL_STORAGE_KEY = "tft-modular.app.v2";
export const LEGACY_APP_KEY = STORAGE_KEY;
export const LEGACY_CLIENT_KEY = "tft-modular:client";
export const CANONICAL_VERSION = 2;

/** Keep these limits aligned with engine_core::replay and replay.ts. */
export const MAX_REPLAY_JSON_BYTES = 1024 * 1024;
export const MAX_REPLAY_COMMANDS = 4096;
export const MAX_REPLAY_COMMAND_BYTES = 16 * 1024;
export const MAX_COLLECTIONS = 200;
export const MAX_REPLAY_RECORDS = 50;
export const MAX_RECENT_MATCHES = 50;
export const MAX_ID_LENGTH = 128;
export const MAX_NAME_LENGTH = 128;
export const U64_MAX_DECIMAL = "18446744073709551615";

const FALLBACK_INSTALLED_AT = "2026-01-01T00:00:00.000Z";

export type CanonicalCollection = CollectionRecord & { legacyId?: string };

export type CanonicalReplay = {
  id: string;
  name: string;
  collectionId: string;
  collectionName: string;
  result: "victory" | "defeat" | "draw" | "unfinished";
  round: number;
  duration: string;
  createdAt: string;
  /** Opaque replay digest (legacy short hashes preserved); pack identity lives in packHash. */
  hash: string;
  packHash?: string;
  payload?: string;
  winner?: string;
  damage?: number;
  survivors?: number;
  traits?: string[];
  replayValidated?: boolean;
};

/** Metadata shown before the bundled reference collection has been hydrated into local state. */
export const DEFAULT_COLLECTION_METADATA = {
  id: "reference_embers",
  name: "Ember Frontier",
  version: "0.1.0",
  units: 3,
  traits: 2,
  hash: "efebea0d281fa386e063fd62251290d5ea11d5d432222dd2b48bc3c5b09bb797",
} as const;

/**
 * Adds the shipped reference pack to a client view without pretending it was
 * imported by the user. The match boot can hydrate this built-in pack from
 * `/reference-mod.json` when the user has not installed another collection.
 */
export function withBundledCollection(state: AppState): AppState {
  if (state.collections.length > 0) return state;
  return {
    ...state,
    collections: [{
      modHash: DEFAULT_COLLECTION_METADATA.hash,
      name: DEFAULT_COLLECTION_METADATA.name,
      version: DEFAULT_COLLECTION_METADATA.version,
      source: "builtin",
      unitCount: DEFAULT_COLLECTION_METADATA.units,
      traitCount: DEFAULT_COLLECTION_METADATA.traits,
      favorite: true,
      installedAt: FALLBACK_INSTALLED_AT,
    }],
    selectedCollectionHash: state.selectedCollectionHash ?? DEFAULT_COLLECTION_METADATA.hash,
  };
}

export type CanonicalCheckpoint = {
  id: string;
  collectionId: string;
  collectionName: string;
  collectionHash: string;
  engineVersion: string;
  round: number;
  stateHash: string;
  replayPayload: string;
  updatedAt: string;
};

export type WorkshopDraftState = {
  draft: {
    manifest: { id: string; name: string; version: string; api_version: string };
    units: Array<{ id: string; name: string; cost: number; traits: string[] }>;
    traits: Array<{ id: string; name: string }>;
    abilities: Array<{ id: string }>;
  };
  step: "manifest" | "units" | "traits" | "abilities";
};

export type CanonicalState = {
  version: 2;
  profile: Profile;
  settings: AppSettings;
  collections: CanonicalCollection[];
  recentMatches: RecentMatch[];
  replays: CanonicalReplay[];
  inProgressMatch: CanonicalCheckpoint | null;
  workshopDraft: WorkshopDraftState | null;
  onboardingCompleted: boolean;
  selectedCollectionHash: string | null;
};

export type MigrationReport = {
  fromV2: boolean;
  legacyApp: boolean;
  legacyClient: boolean;
  dropped: { collections: number; recentMatches: number; replays: number; checkpoint: boolean };
};

/** Strict stable IDs: 1..128 chars, alphanumerics plus `. _ : -`. */
export function isStrictId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_ID_LENGTH &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}

/** Pack identity hashes are always full 64-hex SHA-256 digests. */
export function isHash64Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}

/**
 * Full decimal u64 check: digits plus range against 2^64-1.
 * A regex alone accepts overflows, so the length/lexicographic
 * comparison is load-bearing. Returns the normalized value or null.
 */
export function parseDecimalU64(value: unknown): string | null {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return null;
  const normalized = value.replace(/^0+(?=\d)/, "");
  if (normalized.length > U64_MAX_DECIMAL.length) return null;
  if (normalized.length === U64_MAX_DECIMAL.length && normalized > U64_MAX_DECIMAL) return null;
  return normalized;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function asBoundedString(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  return value;
}

function asSafeCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Replay payload limits: 1MiB total always; when the payload parses as a
 * replay document with a commands array, 4096 commands max and 16KiB per
 * command also apply. Opaque (non-JSON) payloads get the size cap only.
 */
export function isReplayPayloadWithinLimits(payload: unknown): payload is string {
  if (typeof payload !== "string" || payload.length === 0) return false;
  if (utf8ByteLength(payload) > MAX_REPLAY_JSON_BYTES) return false;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return true;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.commands)) return true;
  const commands = parsed.commands as unknown[];
  if (commands.length > MAX_REPLAY_COMMANDS) return false;
  for (const entry of commands) {
    if (utf8ByteLength(JSON.stringify(entry)) > MAX_REPLAY_COMMAND_BYTES) return false;
  }
  return true;
}

function isValidCanonicalCollection(value: unknown): value is CanonicalCollection {
  if (!isRecord(value)) return false;
  if (!isHash64Hex(value.modHash)) return false;
  if (asBoundedString(value.name, MAX_NAME_LENGTH) === null) return false;
  if (asBoundedString(value.version, 32) === null) return false;
  if (value.source !== "builtin" && value.source !== "file" && value.source !== "url" && value.source !== "created" && value.source !== "server") return false;
  if (asSafeCount(value.unitCount) === null || asSafeCount(value.traitCount) === null) return false;
  if (typeof value.favorite !== "boolean") return false;
  if (asBoundedString(value.installedAt, 64) === null) return false;
  if (value.legacyId !== undefined && !isStrictId(value.legacyId)) return false;
  return true;
}

function isValidCanonicalRecentMatch(value: unknown): value is RecentMatch {
  if (!isRecord(value)) return false;
  return (
    isStrictId(value.id) &&
    isHash64Hex(value.modHash) &&
    (value.result === "victory" || value.result === "defeat" || value.result === "draw" || value.result === "unfinished") &&
    asBoundedString(value.updatedAt, 64) !== null
  );
}

function isValidCanonicalReplay(value: unknown): value is CanonicalReplay {
  if (!isRecord(value)) return false;
  if (!isStrictId(value.id)) return false;
  if (asBoundedString(value.name, MAX_NAME_LENGTH) === null) return false;
  if (!isStrictId(value.collectionId)) return false;
  if (asBoundedString(value.collectionName, MAX_NAME_LENGTH) === null) return false;
  if (value.result !== "victory" && value.result !== "defeat" && value.result !== "draw" && value.result !== "unfinished") return false;
  if (asSafeCount(value.round) === null) return false;
  if (asBoundedString(value.duration, 64) === null) return false;
  if (asBoundedString(value.createdAt, 64) === null) return false;
  if (asBoundedString(value.hash, 256) === null) return false;
  if (value.packHash !== undefined && !isHash64Hex(value.packHash)) return false;
  if (value.payload !== undefined && !isReplayPayloadWithinLimits(value.payload)) return false;
  if (value.winner !== undefined && asBoundedString(value.winner, MAX_NAME_LENGTH) === null) return false;
  if (value.damage !== undefined && asSafeCount(value.damage) === null) return false;
  if (value.survivors !== undefined && asSafeCount(value.survivors) === null) return false;
  if (value.traits !== undefined && (!Array.isArray(value.traits) || value.traits.length > 64 || value.traits.some((trait) => asBoundedString(trait, MAX_NAME_LENGTH) === null))) return false;
  if (value.replayValidated !== undefined && typeof value.replayValidated !== "boolean") return false;
  return true;
}

function asDraftText(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_NAME_LENGTH ? value : null;
}

function sanitizeWorkshopDraft(value: unknown): WorkshopDraftState | null {
  if (!isRecord(value) || !isRecord(value.draft) || !isRecord(value.draft.manifest)) return null;
  const draft = value.draft as Record<string, unknown>;
  const manifest = draft.manifest as Record<string, unknown>;
  const id = asDraftText(manifest.id), name = asDraftText(manifest.name), version = asDraftText(manifest.version), apiVersion = asDraftText(manifest.api_version);
  if (id === null || name === null || version === null || apiVersion === null) return null;
  if (value.step !== "manifest" && value.step !== "units" && value.step !== "traits" && value.step !== "abilities") return null;
  if (!Array.isArray(draft.units) || !Array.isArray(draft.traits) || !Array.isArray(draft.abilities) || draft.units.length > 100 || draft.traits.length > 100 || draft.abilities.length > 100) return null;
  const units: WorkshopDraftState["draft"]["units"] = [];
  for (const unit of draft.units) {
    if (!isRecord(unit) || !Array.isArray(unit.traits) || unit.traits.length > 32) return null;
    const unitId = asDraftText(unit.id), unitName = asDraftText(unit.name);
    const cost = unit.cost;
    if (unitId === null || unitName === null || typeof cost !== "number" || !Number.isInteger(cost) || cost < 1 || cost > 5 || unit.traits.some((trait) => asDraftText(trait) === null)) return null;
    units.push({ id: unitId, name: unitName, cost, traits: unit.traits as string[] });
  }
  const traits: WorkshopDraftState["draft"]["traits"] = [];
  for (const trait of draft.traits) {
    if (!isRecord(trait)) return null;
    const traitId = asDraftText(trait.id), traitName = asDraftText(trait.name);
    if (traitId === null || traitName === null) return null;
    traits.push({ id: traitId, name: traitName });
  }
  const abilities: WorkshopDraftState["draft"]["abilities"] = [];
  for (const ability of draft.abilities) {
    if (!isRecord(ability)) return null;
    const abilityId = asDraftText(ability.id);
    if (abilityId === null) return null;
    abilities.push({ id: abilityId });
  }
  return { draft: { manifest: { id, name, version, api_version: apiVersion }, units, traits, abilities }, step: value.step };
}

function isValidCanonicalCheckpoint(value: unknown): value is CanonicalCheckpoint {
  if (!isRecord(value)) return false;
  return (
    isStrictId(value.id) &&
    isStrictId(value.collectionId) &&
    asBoundedString(value.collectionName, MAX_NAME_LENGTH) !== null &&
    isHash64Hex(value.collectionHash) &&
    asBoundedString(value.engineVersion, 32) !== null &&
    asSafeCount(value.round) !== null &&
    parseDecimalU64(value.stateHash) !== null &&
    isReplayPayloadWithinLimits(value.replayPayload) &&
    asBoundedString(value.updatedAt, 64) !== null
  );
}

export function defaultCanonicalState(): CanonicalState {
  return {
    version: CANONICAL_VERSION,
    profile: defaultProfile(),
    settings: defaultSettings(),
    collections: [],
    recentMatches: [],
    replays: [],
    inProgressMatch: null,
    workshopDraft: null,
    onboardingCompleted: false,
    selectedCollectionHash: null,
  };
}

function readJsonKey(storage: StorageLike, key: string): { present: boolean; value: unknown } {
  try {
    const raw = storage.getItem(key);
    if (!raw) return { present: false, value: undefined };
    return { present: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { present: true, value: undefined };
  }
}

function sanitizeCanonicalCollections(value: unknown): { kept: CanonicalCollection[]; dropped: number } {
  if (!Array.isArray(value)) return { kept: [], dropped: 0 };
  const kept: CanonicalCollection[] = [];
  let dropped = 0;
  for (const entry of value) {
    if (isValidCanonicalCollection(entry)) {
      if (kept.length < MAX_COLLECTIONS && !kept.some((c) => c.modHash === entry.modHash)) kept.push({ ...entry });
      else dropped += 1;
    } else {
      dropped += 1;
    }
  }
  return { kept, dropped };
}

/** Map a `tft-modular:client` collection onto the canonical shape. Returns null when strictly invalid. */
function mapClientCollection(entry: unknown): CanonicalCollection | null {
  if (!isRecord(entry)) return null;
  if (!isStrictId(entry.id)) return null;
  if (!isHash64Hex(entry.hash)) return null;
  const name = asBoundedString(entry.name, MAX_NAME_LENGTH);
  const version = asBoundedString(entry.version, 32);
  const unitCount = asSafeCount(entry.units);
  const traitCount = asSafeCount(entry.traits);
  if (name === null || version === null || unitCount === null || traitCount === null) return null;
  if (entry.status !== "ready" && entry.status !== "draft") return null;
  return {
    modHash: entry.hash as string,
    name,
    version,
    source: entry.status === "ready" ? "builtin" : "file",
    unitCount,
    traitCount,
    favorite: false,
    installedAt: FALLBACK_INSTALLED_AT,
    legacyId: entry.id as string,
  };
}

function sanitizeV2Document(parsed: unknown): CanonicalState | null {
  if (!isRecord(parsed) || parsed.version !== CANONICAL_VERSION) return null;
  const fallback = defaultCanonicalState();
  const collections = sanitizeCanonicalCollections(parsed.collections);
  const recentMatches = Array.isArray(parsed.recentMatches) ? parsed.recentMatches.filter(isValidCanonicalRecentMatch).slice(0, MAX_RECENT_MATCHES) : [];
  const replays = Array.isArray(parsed.replays) ? (parsed.replays.filter(isValidCanonicalReplay) as CanonicalReplay[]).slice(0, MAX_REPLAY_RECORDS) : [];
  const checkpoint = isValidCanonicalCheckpoint(parsed.inProgressMatch)
    ? ({ ...(parsed.inProgressMatch as CanonicalCheckpoint) })
    : null;
  const workshopDraft = sanitizeWorkshopDraft(parsed.workshopDraft);
  const selected =
    isHash64Hex(parsed.selectedCollectionHash) && collections.kept.some((c) => c.modHash === parsed.selectedCollectionHash)
      ? (parsed.selectedCollectionHash as string)
      : null;
  return {
    version: CANONICAL_VERSION,
    profile: sanitizeProfile(parsed.profile),
    settings: sanitizeSettings(parsed.settings),
    collections: collections.kept,
    recentMatches,
    replays,
    inProgressMatch: checkpoint,
    workshopDraft,
    onboardingCompleted: parsed.onboardingCompleted === true,
    selectedCollectionHash: selected,
  };
}

/**
 * Migrate every known persisted shape into one canonical v2 state.
 * Pure read: legacy keys are never removed or rewritten. Corrupt keys
 * behave as absent. Per-record failures only bump `report.dropped`.
 */
export function migrateStorage(storage?: StorageLike): { state: CanonicalState; report: MigrationReport } {
  const target = resolveStorage(storage);
  const report: MigrationReport = {
    fromV2: false,
    legacyApp: false,
    legacyClient: false,
    dropped: { collections: 0, recentMatches: 0, replays: 0, checkpoint: false },
  };
  try {
    const v2 = readJsonKey(target, CANONICAL_STORAGE_KEY);
    if (v2.present) {
      const sanitized = sanitizeV2Document(v2.value);
      if (sanitized) {
        report.fromV2 = true;
        return { state: sanitized, report };
      }
    }

    const state = defaultCanonicalState();
    const hashIndex = new Map<string, CanonicalCollection>();
    const track = (record: CanonicalCollection): void => {
      if (state.collections.length >= MAX_COLLECTIONS) {
        report.dropped.collections += 1;
        return;
      }
      if (hashIndex.has(record.modHash)) {
        report.dropped.collections += 1;
        return;
      }
      hashIndex.set(record.modHash, record);
      state.collections.push(record);
    };

    /* Source 1: legacy `tft-modular.app.v1` document. */
    const app = readJsonKey(target, LEGACY_APP_KEY);
    let hadLegacyApp = false;
    if (app.present && isRecord(app.value) && (app.value as Record<string, unknown>).version === CURRENT_VERSION) {
      hadLegacyApp = true;
      report.legacyApp = true;
      const doc = app.value as Record<string, unknown>;
      state.profile = sanitizeProfile(doc.profile);
      state.settings = sanitizeSettings(doc.settings);
      const collections = sanitizeCanonicalCollections(doc.collections);
      for (const record of collections.kept) track(record);
      report.dropped.collections += collections.dropped;
      const recentMatches = Array.isArray(doc.recentMatches) ? doc.recentMatches : [];
      for (const entry of recentMatches) {
        if (isValidCanonicalRecentMatch(entry)) {
          if (state.recentMatches.length < MAX_RECENT_MATCHES) state.recentMatches.push({ ...entry });
          else report.dropped.recentMatches += 1;
        } else {
          report.dropped.recentMatches += 1;
        }
      }
      state.onboardingCompleted = doc.onboardingCompleted === true;
      if (
        isHash64Hex(doc.selectedCollectionHash) &&
        state.collections.some((c) => c.modHash === doc.selectedCollectionHash)
      ) {
        state.selectedCollectionHash = doc.selectedCollectionHash as string;
      }
    }

    /* Source 2: legacy `tft-modular:client` document. Fills gaps only. */
    const client = readJsonKey(target, LEGACY_CLIENT_KEY);
    if (client.present && isRecord(client.value)) {
      const doc = client.value as Record<string, unknown>;
      if (!Array.isArray(doc.collections) && !isRecord(doc.preferences)) {
        /* Not a recognizable client document: ignore without claiming the source. */
      } else {
        report.legacyClient = true;
        if (!hadLegacyApp) {
          if (isRecord(doc.profile)) {
            const fallback = defaultProfile();
            const displayName = asBoundedString(doc.profile.displayName, MAX_NAME_LENGTH);
            const handle = asBoundedString(doc.profile.handle, MAX_ID_LENGTH);
            const createdAt = asBoundedString(doc.profile.createdAt, 64);
            state.profile = {
              id: fallback.id,
              displayName: displayName ?? fallback.displayName,
              avatarSeed: handle && isStrictId(handle) ? handle : fallback.avatarSeed,
              createdAt: createdAt ?? fallback.createdAt,
            };
          }
          if (isRecord(doc.preferences)) {
            const fallback = defaultSettings();
            state.settings = {
              ...fallback,
              contrast: doc.preferences.highContrast === true ? "high" : fallback.contrast,
              reducedMotion: typeof doc.preferences.reducedMotion === "boolean" ? (doc.preferences.reducedMotion as boolean) : fallback.reducedMotion,
            };
          }
        }
        if (Array.isArray(doc.collections)) {
          for (const entry of doc.collections) {
            const mapped = mapClientCollection(entry);
            if (mapped) track(mapped);
            else report.dropped.collections += 1;
          }
        }
        const idToHash = new Map<string, string>();
        for (const record of state.collections) {
          if (record.legacyId) idToHash.set(record.legacyId, record.modHash);
        }
        if (isRecord(doc.recentMatch) && isStrictId(doc.recentMatch.id) && isStrictId(doc.recentMatch.collectionId)) {
          const modHash = idToHash.get(doc.recentMatch.collectionId as string);
          const updatedAt = asBoundedString(doc.recentMatch.updatedAt, 64);
          if (modHash && updatedAt) {
            state.recentMatches.push({ id: doc.recentMatch.id as string, modHash, result: "unfinished", updatedAt });
          } else {
            report.dropped.recentMatches += 1;
          }
        } else if (doc.recentMatch != null) {
          report.dropped.recentMatches += 1;
        }
        if (Array.isArray(doc.replays)) {
          for (const entry of doc.replays) {
            if (isValidCanonicalReplay(entry)) {
              if (state.replays.length < MAX_REPLAY_RECORDS) state.replays.push({ ...(entry as CanonicalReplay) });
              else report.dropped.replays += 1;
            } else {
              report.dropped.replays += 1;
            }
          }
        }
        if (doc.inProgressMatch != null) {
          if (isValidCanonicalCheckpoint(doc.inProgressMatch)) {
            state.inProgressMatch = { ...(doc.inProgressMatch as CanonicalCheckpoint) };
          } else {
            report.dropped.checkpoint = true;
          }
        }
      }
    }

    return { state, report };
  } catch {
    return { state: defaultCanonicalState(), report };
  }
}

/** Load the canonical v2 state, migrating both legacy keys on first run. Never throws. */
export function loadCanonicalState(storage?: StorageLike): CanonicalState {
  return migrateStorage(storage).state;
}

/** Persist a canonical v2 state. Invalid records are filtered before write. Never throws. */
export function saveCanonicalState(state: CanonicalState, storage?: StorageLike): boolean {
  try {
    const collections = sanitizeCanonicalCollections(state.collections);
    const replays = Array.isArray(state.replays) ? (state.replays.filter(isValidCanonicalReplay) as CanonicalReplay[]) : [];
    const recentMatches = Array.isArray(state.recentMatches) ? state.recentMatches.filter(isValidCanonicalRecentMatch) : [];
    const payload: CanonicalState = {
      version: CANONICAL_VERSION,
      profile: sanitizeProfile(state.profile),
      settings: sanitizeSettings(state.settings),
      collections: collections.kept,
      recentMatches: recentMatches.slice(0, MAX_RECENT_MATCHES),
      replays: replays.slice(0, MAX_REPLAY_RECORDS),
      inProgressMatch: isValidCanonicalCheckpoint(state.inProgressMatch) ? { ...(state.inProgressMatch as CanonicalCheckpoint) } : null,
      workshopDraft: sanitizeWorkshopDraft(state.workshopDraft),
      onboardingCompleted: state.onboardingCompleted === true,
      selectedCollectionHash:
        isHash64Hex(state.selectedCollectionHash) && collections.kept.some((c) => c.modHash === state.selectedCollectionHash)
          ? (state.selectedCollectionHash as string)
          : null,
    };
    const serialized = JSON.stringify(payload);
    if (utf8ByteLength(serialized) > MAX_REPLAY_JSON_BYTES) return false;
    resolveStorage(storage).setItem(CANONICAL_STORAGE_KEY, serialized);
    return true;
  } catch {
    /* best effort */
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Local-only product metrics.                                         */
/*                                                                      */
/* Metrics are deliberately separate from game state: consent can be   */
/* revoked without affecting saves, and an export cannot contain a     */
/* profile, pack payload or replay. Remote collection is not an exposed */
/* capability in this version.                                         */
/* ------------------------------------------------------------------ */

export const LOCAL_METRICS_STORAGE_KEY = "tft-modular.metrics.v1";
export const LOCAL_METRICS_VERSION = 1 as const;
export const LOCAL_METRIC_NAMES = [
  "time-to-first-match",
  "first-session-completion",
  "second-match",
  "mod-load-result",
  "replay",
  "onboarding",
  "combat-completion",
  "long-task",
] as const;
export type LocalMetricName = (typeof LOCAL_METRIC_NAMES)[number];
export const MAX_LOCAL_METRIC_EVENTS = 1_000;
const MAX_LOCAL_METRIC_CODE_LENGTH = 64;

export type LocalMetricEvent = {
  name: LocalMetricName;
  occurredAt: string;
  value?: number;
  code?: string;
};

export type LocalMetricsState = {
  version: typeof LOCAL_METRICS_VERSION;
  optIn: boolean;
  /** Explicitly fixed until a separately reviewed remote processor exists. */
  remoteCollection: "disabled";
  events: LocalMetricEvent[];
};

export type LocalMetricDetails = {
  value?: number;
  code?: string;
  occurredAt?: string;
  readonly [key: string]: unknown;
};

function defaultLocalMetrics(): LocalMetricsState {
  return { version: LOCAL_METRICS_VERSION, optIn: false, remoteCollection: "disabled", events: [] };
}

function isLocalMetricName(value: unknown): value is LocalMetricName {
  return typeof value === "string" && (LOCAL_METRIC_NAMES as readonly string[]).includes(value);
}

function sanitizeMetricCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, MAX_LOCAL_METRIC_CODE_LENGTH);
  return code || undefined;
}

function sanitizeMetricEvent(value: unknown): LocalMetricEvent | null {
  if (!isRecord(value) || !isLocalMetricName(value.name)) return null;
  const occurredAt = asBoundedString(value.occurredAt, 64);
  if (occurredAt === null) return null;
  const event: LocalMetricEvent = { name: value.name, occurredAt };
  if (typeof value.value === "number" && Number.isFinite(value.value) && value.value >= 0 && value.value <= Number.MAX_SAFE_INTEGER) {
    event.value = value.value;
  }
  const code = sanitizeMetricCode(value.code);
  if (code !== undefined) event.code = code;
  return event;
}

function saveLocalMetrics(metrics: LocalMetricsState, storage?: StorageLike): boolean {
  try {
    resolveStorage(storage).setItem(LOCAL_METRICS_STORAGE_KEY, JSON.stringify(metrics));
    return true;
  } catch {
    return false;
  }
}

/** Load local metrics; malformed data and opted-out records are inert. */
export function loadLocalMetrics(storage?: StorageLike): LocalMetricsState {
  const fallback = defaultLocalMetrics();
  try {
    const raw = resolveStorage(storage).getItem(LOCAL_METRICS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== LOCAL_METRICS_VERSION) return fallback;
    const optIn = parsed.optIn === true;
    if (!optIn) return { ...fallback };
    const events = Array.isArray(parsed.events)
      ? parsed.events.map(sanitizeMetricEvent).filter((event): event is LocalMetricEvent => event !== null).slice(-MAX_LOCAL_METRIC_EVENTS)
      : [];
    return { version: LOCAL_METRICS_VERSION, optIn: true, remoteCollection: "disabled", events };
  } catch {
    return fallback;
  }
}

/** Set local measurement consent. Revoking consent erases all retained events. */
export function setLocalMetricsOptIn(optIn: boolean, storage?: StorageLike): LocalMetricsState {
  const next = optIn
    ? { ...loadLocalMetrics(storage), optIn: true, remoteCollection: "disabled" as const }
    : defaultLocalMetrics();
  saveLocalMetrics(next, storage);
  return next;
}

/** Record one bounded, anonymous metric only after explicit local opt-in. */
export function recordLocalMetric(name: LocalMetricName, details: LocalMetricDetails = {}, storage?: StorageLike): boolean {
  const current = loadLocalMetrics(storage);
  if (!current.optIn || !isLocalMetricName(name)) return false;
  const occurredAt = typeof details.occurredAt === "string" && details.occurredAt.length <= 64
    ? details.occurredAt
    : new Date().toISOString();
  const event = sanitizeMetricEvent({ name, occurredAt, value: details.value, code: details.code });
  if (!event) return false;
  return saveLocalMetrics({ ...current, events: [...current.events, event].slice(-MAX_LOCAL_METRIC_EVENTS) }, storage);
}

/** Export only the versioned, already-sanitized local metrics document. */
export function exportLocalMetrics(storage?: StorageLike): string {
  return JSON.stringify(loadLocalMetrics(storage));
}

export type CacheStorageLike = {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
};

export type IndexedDbLike = {
  deleteDatabase(name: string): unknown;
};

export type ServiceWorkerControllerLike = {
  postMessage(message: unknown): void;
};

export type ResetLocalDataOptions = {
  /** Reset is intentionally a confirmation-gated operation. */
  confirm?: () => boolean | Promise<boolean>;
  storage?: StorageLike;
  cacheStorage?: CacheStorageLike;
  indexedDb?: IndexedDbLike;
  serviceWorker?: ServiceWorkerControllerLike;
};

export type ResetLocalDataResult = {
  confirmed: boolean;
  state: CanonicalState;
  metrics: LocalMetricsState;
  deletedCaches: string[];
  deletedDatabase: boolean;
};

function browserCacheStorage(): CacheStorageLike | undefined {
  try {
    return (globalThis as typeof globalThis & { caches?: CacheStorageLike }).caches;
  } catch {
    return undefined;
  }
}

function browserIndexedDb(): IndexedDbLike | undefined {
  try {
    return (globalThis as typeof globalThis & { indexedDB?: IndexedDbLike }).indexedDB;
  } catch {
    return undefined;
  }
}

function browserServiceWorker(): ServiceWorkerControllerLike | undefined {
  try {
    return (globalThis as typeof globalThis & { navigator?: { serviceWorker?: { controller?: ServiceWorkerControllerLike } } }).navigator?.serviceWorker?.controller;
  } catch {
    return undefined;
  }
}

async function deleteCacheDatabase(target: IndexedDbLike | undefined): Promise<boolean> {
  if (!target) return false;
  try {
    const request = target.deleteDatabase("tft-mod-cache") as { then?: (onFulfilled: () => void, onRejected: () => void) => unknown; onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } | undefined;
    if (!request) return true;
    if (typeof request.then === "function") {
      await new Promise<void>((resolve) => request.then?.(() => resolve(), () => resolve()));
      return true;
    }
    if ("onsuccess" in request || "onerror" in request) {
      await new Promise<void>((resolve) => {
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Confirmation-gated full local reset. It removes both app schema keys and
 * legacy keys, drops the IndexedDB mod cache, and deletes every CacheStorage
 * entry so an active service worker cannot restore a stale checkpoint.
 */
export async function resetLocalData(options: ResetLocalDataOptions = {}): Promise<ResetLocalDataResult> {
  const confirmed = options.confirm ? await options.confirm() : false;
  if (!confirmed) {
    return {
      confirmed: false,
      state: loadCanonicalState(options.storage),
      metrics: loadLocalMetrics(options.storage),
      deletedCaches: [],
      deletedDatabase: false,
    };
  }

  const target = resolveStorage(options.storage);
  for (const key of [STORAGE_KEY, CANONICAL_STORAGE_KEY, LEGACY_CLIENT_KEY, LOCAL_METRICS_STORAGE_KEY]) {
    try { target.removeItem(key); } catch { /* best effort */ }
  }

  const cacheStorage = options.cacheStorage ?? browserCacheStorage();
  const deletedCaches: string[] = [];
  if (cacheStorage) {
    try {
      const names = await cacheStorage.keys();
      for (const name of names) {
        try {
          if (await cacheStorage.delete(name)) deletedCaches.push(name);
        } catch { /* best effort */ }
      }
    } catch { /* best effort */ }
  }
  try { (options.serviceWorker ?? browserServiceWorker())?.postMessage({ type: "PURGE", confirm: true }); } catch { /* best effort */ }
  const deletedDatabase = await deleteCacheDatabase(options.indexedDb ?? browserIndexedDb());
  return {
    confirmed: true,
    state: defaultCanonicalState(),
    metrics: defaultLocalMetrics(),
    deletedCaches,
    deletedDatabase,
  };
}
