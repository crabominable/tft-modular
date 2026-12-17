import {
  defaultCanonicalState,
  isHash64Hex,
  isReplayPayloadWithinLimits,
  isStrictId,
  loadCanonicalState,
  MAX_COLLECTIONS,
  MAX_NAME_LENGTH,
  MAX_REPLAY_RECORDS,
  parseDecimalU64,
  saveCanonicalState,
  type CanonicalCheckpoint,
  type CanonicalCollection,
  type CanonicalReplay,
  type CanonicalState,
  type WorkshopDraftState,
  type AppState,
  type RecentMatch,
} from "./persistence.ts";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type CollectionRecord = { id: string; name: string; version: string; units: number; traits: number; hash: string; status: "ready" | "draft" };
export type ClientPreferences = { reducedMotion: boolean; highContrast: boolean };
export type ProfileRecord = { displayName: string; handle: string; createdAt: string };
export type RecentMatchRecord = { id: string; collectionId: string; collectionName: string; phase: "planning" | "combat" | "result"; updatedAt: string };
export type ReplayRecord = { id: string; name: string; collectionId: string; collectionName: string; result: "victory" | "defeat" | "draw" | "unfinished"; round: number; duration: string; createdAt: string; hash: string; packHash?: string; payload?: string; winner?: string; damage?: number; survivors?: number; traits?: string[]; replayValidated?: boolean };
export type InProgressMatchRecord = {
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
export type ClientState = { version: 1; collections: CollectionRecord[]; preferences: ClientPreferences; profile: ProfileRecord; recentMatch: RecentMatchRecord | null; replays: ReplayRecord[]; inProgressMatch: InProgressMatchRecord | null };

const FALLBACK_INSTALLED_AT = "2026-01-01T00:00:00.000Z";

/**
 * ClientStore facade over the canonical v2 persistence layer.
 *
 * Construction loads through the v2 migrator (reads `tft-modular.app.v2`,
 * then both legacy keys) and writes the migrated result back to the v2 key
 * only. Mutations persist via `saveCanonicalState`, which filters invalid
 * records before write. Legacy keys are never written, removed, or used as
 * a source of truth after migration.
 */
export class ClientStore {
  readonly storage: StorageLike;
  private state: CanonicalState;

  constructor(storage?: StorageLike) {
    this.storage = storage ?? (typeof localStorage !== "undefined" ? localStorage : { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    this.state = loadCanonicalState(this.storage);
    this.write();
  }
  /** Refresh the in-memory facade after another local store instance writes. */
  refresh(): void { this.state = loadCanonicalState(this.storage); }

  collections(): CollectionRecord[] { return this.state.collections.map(toLegacyCollection); }
  /** Snapshot the v1-shaped view used by route renderers without creating a second persisted source. */
  appState(): AppState {
    return {
      version: 1,
      profile: { ...this.state.profile },
      settings: { ...this.state.settings },
      collections: this.state.collections.map((entry) => ({
        modHash: entry.modHash,
        name: entry.name,
        version: entry.version,
        source: entry.source,
        unitCount: entry.unitCount,
        traitCount: entry.traitCount,
        favorite: entry.favorite,
        installedAt: entry.installedAt,
        ...(entry.legacyId ? { legacyId: entry.legacyId } : {}),
      })),
      recentMatches: this.state.recentMatches.map((entry) => ({ ...entry })),
      onboardingCompleted: this.state.onboardingCompleted,
      selectedCollectionHash: this.state.selectedCollectionHash,
    };
  }
  profile(): ProfileRecord {
    return {
      displayName: this.state.profile.displayName,
      handle: this.state.profile.avatarSeed,
      createdAt: this.state.profile.createdAt,
    };
  }
  recentMatch(): RecentMatchRecord | null {
    const head = this.state.recentMatches[0];
    return head ? toLegacyRecentMatch(head, this.state.collections) : null;
  }
  inProgressMatch(): InProgressMatchRecord | null { return this.state.inProgressMatch ? { ...this.state.inProgressMatch } : null; }
  replays(): ReplayRecord[] { return this.state.replays.map((replay) => ({ ...replay })); }
  workshopDraft(): WorkshopDraftState | null { return this.state.workshopDraft ? structuredClone(this.state.workshopDraft) : null; }
  setWorkshopDraft(workshopDraft: WorkshopDraftState | null): boolean { return this.commit({ ...this.state, workshopDraft }); }
  replayById(id: string): ReplayRecord | undefined {
    const replay = this.state.replays.find((entry) => entry.id === id);
    return replay ? { ...replay, ...(replay.traits ? { traits: [...replay.traits] } : {}) } : undefined;
  }
  collectionByHash(hash: string): CollectionRecord | undefined {
    const collection = this.state.collections.find((entry) => entry.modHash.toLowerCase() === hash.toLowerCase());
    return collection ? toLegacyCollection(collection) : undefined;
  }
  /** Active collection as a canonical pack hash (modHash), or null when nothing is selected. */
  selectedCollectionHash(): string | null { return this.state.selectedCollectionHash; }
  preference(key: keyof ClientPreferences): boolean {
    return key === "reducedMotion" ? this.state.settings.reducedMotion : this.state.settings.contrast === "high";
  }
  setPreference(key: keyof ClientPreferences, value: boolean): void {
    this.state = {
      ...this.state,
      settings: key === "reducedMotion"
        ? { ...this.state.settings, reducedMotion: value }
        : { ...this.state.settings, contrast: value ? "high" : "default" },
    };
    this.write();
  }
  setProfile(profile: Partial<ProfileRecord>): void {
    const displayName = typeof profile.displayName === "string" && profile.displayName.length > 0 && profile.displayName.length <= MAX_NAME_LENGTH
      ? profile.displayName
      : this.state.profile.displayName;
    const avatarSeed = typeof profile.handle === "string" && isStrictId(profile.handle)
      ? profile.handle
      : this.state.profile.avatarSeed;
    const createdAt = typeof profile.createdAt === "string" && profile.createdAt.length > 0 && profile.createdAt.length <= 64
      ? profile.createdAt
      : this.state.profile.createdAt;
    this.state = { ...this.state, profile: { ...this.state.profile, displayName, avatarSeed, createdAt } };
    this.write();
  }
  setRecentMatch(match: RecentMatchRecord | null): void {
    if (match === null) {
      this.state = { ...this.state, recentMatches: [] };
      this.write();
      return;
    }
    const mapped = toCanonicalRecentMatch(match, this.state.collections);
    if (!mapped) return; /* invalid input never clobbers the stored record */
    this.state = { ...this.state, recentMatches: [mapped] };
    this.write();
  }
  setInProgressMatch(match: InProgressMatchRecord | null): void {
    if (match === null) {
      this.state = { ...this.state, inProgressMatch: null };
      this.write();
      return;
    }
    if (!isValidCheckpoint(match)) return; /* overflow/invalid never clobbers a valid checkpoint */
    this.state = { ...this.state, inProgressMatch: { ...match } };
    this.write();
  }
  saveInProgressMatch(match: InProgressMatchRecord): void { this.setInProgressMatch(match); }
  clearInProgressMatch(): void { this.setInProgressMatch(null); }
  /** Select by legacy collection id or canonical pack hash. Unknown values clear the selection. */
  selectCollection(idOrHash: string | null): void {
    if (idOrHash === null) {
      this.state = { ...this.state, selectedCollectionHash: null };
      this.write();
      return;
    }
    const found = this.state.collections.find((entry) => entry.legacyId === idOrHash || entry.modHash === idOrHash);
    this.state = { ...this.state, selectedCollectionHash: found ? found.modHash : null };
    this.write();
  }
  addReplay(replay: ReplayRecord): void {
    if (!isValidReplay(replay)) return; /* oversized/invalid payloads never clobber history */
    this.state = {
      ...this.state,
      replays: [replay, ...this.state.replays.filter((entry) => entry.id !== replay.id)].slice(0, MAX_REPLAY_RECORDS),
      recentMatches: [],
      inProgressMatch: replay.result !== "unfinished" && this.state.inProgressMatch?.id === replay.id
        ? null
        : this.state.inProgressMatch,
    };
    this.write();
  }
  clearLocalData(): void { this.commit(defaultCanonicalState()); }
  addCollection(collection: CollectionRecord): void {
    this.installCollection(collection, false);
  }

  /**
   * Commit one validated collection while preserving every unrelated piece of
   * canonical state. A failed storage write leaves both memory and disk alone.
   * New installs become the active collection; callers can opt out for legacy
   * add-only behavior.
   */
  installCollection(collection: CollectionRecord | CanonicalCollection, select = true): boolean {
    const mapped = "modHash" in collection
      ? toCanonicalInstalledCollection(collection)
      : toCanonicalCollection(collection);
    if (!mapped) return false; /* short hashes and malformed packs are never persisted */
    const next: CanonicalState = {
      ...this.state,
      collections: [mapped, ...this.state.collections.filter((entry) => entry.modHash !== mapped.modHash)].slice(0, MAX_COLLECTIONS),
      selectedCollectionHash: select ? mapped.modHash : this.state.selectedCollectionHash,
    };
    return this.commit(next);
  }

  /** Replace only the view-state fields, retaining canonical replays/checkpoint data. */
  updateAppState(next: AppState): boolean {
    const collections: CanonicalCollection[] = [];
    for (const entry of next.collections) {
      const mapped = toCanonicalInstalledCollection(entry);
      if (!mapped) return false;
      collections.push(mapped);
    }
    const selected = collections.some((entry) => entry.modHash === next.selectedCollectionHash)
      ? next.selectedCollectionHash
      : null;
    return this.commit({
      ...this.state,
      profile: { ...next.profile },
      settings: { ...next.settings },
      collections,
      recentMatches: next.recentMatches.map((entry) => ({ ...entry })),
      onboardingCompleted: next.onboardingCompleted === true,
      selectedCollectionHash: selected,
    });
  }

  private commit(next: CanonicalState): boolean {
    if (!saveCanonicalState(next, this.storage)) return false;
    this.state = next;
    return true;
  }

  private write(): boolean {
    return saveCanonicalState(this.state, this.storage);
  }
}

function toLegacyCollection(entry: CanonicalCollection): CollectionRecord {
  return {
    id: entry.legacyId ?? entry.modHash,
    name: entry.name,
    version: entry.version,
    units: entry.unitCount,
    traits: entry.traitCount,
    hash: entry.modHash,
    status: entry.source === "builtin" ? "ready" : "draft",
  };
}

/** Map a legacy collection onto the canonical shape. Null when strictly invalid (e.g. short hash). */
function toCanonicalCollection(entry: CollectionRecord): CanonicalCollection | null {
  if (!entry || typeof entry !== "object") return null;
  if (!isStrictId(entry.id)) return null;
  if (!isHash64Hex(entry.hash)) return null;
  if (typeof entry.name !== "string" || entry.name.length === 0 || entry.name.length > MAX_NAME_LENGTH) return null;
  if (typeof entry.version !== "string" || entry.version.length === 0 || entry.version.length > 32) return null;
  if (!Number.isSafeInteger(entry.units) || entry.units < 0) return null;
  if (!Number.isSafeInteger(entry.traits) || entry.traits < 0) return null;
  if (entry.status !== "ready" && entry.status !== "draft") return null;
  return {
    modHash: entry.hash,
    name: entry.name,
    version: entry.version,
    source: entry.status === "ready" ? "builtin" : "file",
    unitCount: entry.units,
    traitCount: entry.traits,
    favorite: false,
    installedAt: FALLBACK_INSTALLED_AT,
    legacyId: entry.id,
  };
}

function toCanonicalInstalledCollection(entry: CanonicalCollection): CanonicalCollection | null {
  if (!entry || typeof entry !== "object") return null;
  if (!isHash64Hex(entry.modHash) || typeof entry.name !== "string" || entry.name.length === 0 || entry.name.length > MAX_NAME_LENGTH) return null;
  if (typeof entry.version !== "string" || entry.version.length === 0 || entry.version.length > 32) return null;
  if (entry.source !== "builtin" && entry.source !== "file" && entry.source !== "url" && entry.source !== "created" && entry.source !== "server") return null;
  if (!Number.isSafeInteger(entry.unitCount) || entry.unitCount < 0) return null;
  if (!Number.isSafeInteger(entry.traitCount) || entry.traitCount < 0) return null;
  if (typeof entry.favorite !== "boolean" || typeof entry.installedAt !== "string" || entry.installedAt.length === 0 || entry.installedAt.length > 64) return null;
  if (entry.legacyId !== undefined && !isStrictId(entry.legacyId)) return null;
  return { ...entry };
}

function toLegacyRecentMatch(entry: RecentMatch, collections: CanonicalCollection[]): RecentMatchRecord {
  const collection = collections.find((c) => c.modHash === entry.modHash);
  return {
    id: entry.id,
    collectionId: collection?.legacyId ?? entry.modHash,
    collectionName: collection?.name ?? "",
    phase: entry.result === "unfinished" ? "combat" : "result",
    updatedAt: entry.updatedAt,
  };
}

/**
 * Legacy phases collapse onto canonical results: planning/combat are live
 * matches ("unfinished"), a bare "result" carries no winner so it maps to
 * the neutral "draw". Unresolvable collection ids are rejected (null).
 */
function toCanonicalRecentMatch(match: RecentMatchRecord, collections: CanonicalCollection[]): RecentMatch | null {
  if (!match || typeof match !== "object") return null;
  if (!isStrictId(match.id)) return null;
  const byLegacy = collections.find((c) => c.legacyId === match.collectionId);
  const modHash = byLegacy ? byLegacy.modHash : isHash64Hex(match.collectionId) ? match.collectionId : null;
  if (!modHash) return null;
  if (typeof match.updatedAt !== "string" || match.updatedAt.length === 0 || match.updatedAt.length > 64) return null;
  if (match.phase !== "planning" && match.phase !== "combat" && match.phase !== "result") return null;
  return {
    id: match.id,
    modHash,
    result: match.phase === "result" ? "draw" : "unfinished",
    updatedAt: match.updatedAt,
  };
}

function asBounded(value: unknown, max: number): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isValidReplay(value: ReplayRecord): value is CanonicalReplay {
  if (!value || typeof value !== "object") return false;
  if (!isStrictId(value.id)) return false;
  if (!asBounded(value.name, MAX_NAME_LENGTH)) return false;
  if (!isStrictId(value.collectionId)) return false;
  if (!asBounded(value.collectionName, MAX_NAME_LENGTH)) return false;
  if (value.result !== "victory" && value.result !== "defeat" && value.result !== "draw" && value.result !== "unfinished") return false;
  if (!Number.isSafeInteger(value.round) || value.round < 0) return false;
  if (!asBounded(value.duration, 64)) return false;
  if (!asBounded(value.createdAt, 64)) return false;
  if (!asBounded(value.hash, 256)) return false;
  if (value.packHash !== undefined && !isHash64Hex(value.packHash)) return false;
  if (value.payload !== undefined && !isReplayPayloadWithinLimits(value.payload)) return false;
  if (value.winner !== undefined && !asBounded(value.winner, MAX_NAME_LENGTH)) return false;
  if (value.damage !== undefined && (!Number.isSafeInteger(value.damage) || value.damage < 0)) return false;
  if (value.survivors !== undefined && (!Number.isSafeInteger(value.survivors) || value.survivors < 0)) return false;
  if (value.traits !== undefined && (!Array.isArray(value.traits) || value.traits.length > 64 || value.traits.some((trait) => !asBounded(trait, MAX_NAME_LENGTH)))) return false;
  if (value.replayValidated !== undefined && typeof value.replayValidated !== "boolean") return false;
  return true;
}

function isValidCheckpoint(value: InProgressMatchRecord): value is CanonicalCheckpoint {
  if (!value || typeof value !== "object") return false;
  return (
    isStrictId(value.id) &&
    isStrictId(value.collectionId) &&
    asBounded(value.collectionName, MAX_NAME_LENGTH) &&
    isHash64Hex(value.collectionHash) &&
    asBounded(value.engineVersion, 32) &&
    Number.isSafeInteger(value.round) &&
    value.round >= 0 &&
    parseDecimalU64(value.stateHash) !== null &&
    isReplayPayloadWithinLimits(value.replayPayload) &&
    asBounded(value.updatedAt, 64)
  );
}
