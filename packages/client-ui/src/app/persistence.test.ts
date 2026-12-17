import test from "node:test";
import assert from "node:assert/strict";
import {
  CANONICAL_STORAGE_KEY,
  DEFAULT_COLLECTION_METADATA,
  LEGACY_CLIENT_KEY,
  LOCAL_METRICS_STORAGE_KEY,
  LOCAL_METRICS_VERSION,
  LOCAL_METRIC_NAMES,
  MAX_REPLAY_COMMAND_BYTES,
  MAX_REPLAY_COMMANDS,
  MAX_REPLAY_JSON_BYTES,
  STORAGE_KEY,
  U64_MAX_DECIMAL,
  clearAppData,
  defaultAppState,
  defaultCanonicalState,
  exportLocalMetrics,
  isHash64Hex,
  isReplayPayloadWithinLimits,
  isStrictId,
  loadAppState,
  loadCanonicalState,
  withBundledCollection,
  migrateStorage,
  parseDecimalU64,
  loadLocalMetrics,
  recordLocalMetric,
  resetLocalData,
  saveAppState,
  saveCanonicalState,
  setLocalMetricsOptIn,
  type AppState,
} from "./persistence.ts";

type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function memoryStorage(seed?: Record<string, string>): StorageLike {
  const data = new Map<string, string>(Object.entries(seed ?? {}));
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

test("storage key is versioned", () => {
  assert.equal(STORAGE_KEY, "tft-modular.app.v1");
});

test("empty storage returns defaults", () => {
  const state = loadAppState(memoryStorage());
  assert.deepEqual(state, defaultAppState());
  assert.equal(state.onboardingCompleted, false);
  assert.equal(state.settings.language, "pt-BR");
  assert.deepEqual(state.collections, []);
});

test("fresh client views expose the bundled reference collection without persisting it as a user pack", () => {
  const state = loadAppState(memoryStorage());
  const visible = withBundledCollection(state);

  assert.equal(state.collections.length, 0);
  assert.equal(visible.collections.length, 1);
  assert.equal(visible.collections[0]?.modHash, DEFAULT_COLLECTION_METADATA.hash);
  assert.equal(visible.collections[0]?.source, "builtin");
  assert.equal(visible.selectedCollectionHash, DEFAULT_COLLECTION_METADATA.hash);
});

test("valid storage round-trips", () => {
  const storage = memoryStorage();
  const next: AppState = {
    ...defaultAppState(),
    profile: { id: "p1", displayName: "Lucas", avatarSeed: "seed-1", createdAt: "2026-09-01" },
    settings: { language: "pt-BR", scale: "compact", contrast: "high", reducedMotion: true, audio: false },
    collections: [
      {
        modHash: "abc123",
        name: "Shinobi",
        version: "1.0.0",
        source: "builtin",
        unitCount: 12,
        traitCount: 4,
        favorite: true,
        installedAt: "2026-09-01",
      },
    ],
    recentMatches: [{ id: "m1", modHash: "abc123", result: "victory", updatedAt: "2026-09-02" }],
    onboardingCompleted: true,
    selectedCollectionHash: "abc123",
  };
  saveAppState(next, storage);
  assert.deepEqual(loadAppState(storage), next);
});

test("malformed JSON returns defaults and never throws", () => {
  const storage = memoryStorage({ [STORAGE_KEY]: "{not-json" });
  assert.doesNotThrow(() => loadAppState(storage));
  assert.deepEqual(loadAppState(storage), defaultAppState());
});

test("unknown version returns defaults and never throws", () => {
  const storage = memoryStorage({ [STORAGE_KEY]: JSON.stringify({ ...defaultAppState(), version: 99 }) });
  assert.doesNotThrow(() => loadAppState(storage));
  assert.deepEqual(loadAppState(storage), defaultAppState());
});

test("missing nested settings are filled with defaults", () => {
  const raw = JSON.stringify({ version: 1, profile: { id: "p1", displayName: "A", avatarSeed: "s", createdAt: "2026-09-01" } });
  const state = loadAppState(memoryStorage({ [STORAGE_KEY]: raw }));
  assert.equal(state.settings.language, "pt-BR");
  assert.equal(state.settings.scale, "comfortable");
  assert.equal(state.settings.contrast, "default");
  assert.equal(state.settings.reducedMotion, false);
  assert.equal(state.settings.audio, true);
  assert.deepEqual(state.collections, []);
});

test("preserves a valid collection while dropping an invalid record", () => {
  const valid = {
    modHash: "good",
    name: "Good Pack",
    version: "1.0.0",
    source: "file",
    unitCount: 4,
    traitCount: 2,
    favorite: false,
    installedAt: "2026-09-01",
  };
  const invalid = { name: "Broken", version: "x" };
  const raw = JSON.stringify({ ...defaultAppState(), collections: [valid, invalid] });
  const state = loadAppState(memoryStorage({ [STORAGE_KEY]: raw }));
  assert.equal(state.collections.length, 1);
  assert.equal(state.collections[0]?.modHash, "good");
});

test("clearAppData resets storage to defaults", () => {
  const storage = memoryStorage();
  const dirty: AppState = { ...defaultAppState(), onboardingCompleted: true, selectedCollectionHash: "x" };
  saveAppState(dirty, storage);
  const reset = clearAppData(storage);
  assert.deepEqual(reset, defaultAppState());
  assert.deepEqual(loadAppState(storage), defaultAppState());
});

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function legacyAppCollection(modHash: string, name = "Pack") {
  return {
    modHash,
    name,
    version: "1.0.0",
    source: "builtin",
    unitCount: 12,
    traitCount: 4,
    favorite: false,
    installedAt: "2026-09-01",
  };
}

function clientCheckpoint(overrides: Record<string, unknown> = {}) {
  return {
    id: "match-1",
    collectionId: "pack-b",
    collectionName: "Pack B",
    collectionHash: HASH_B,
    engineVersion: "0.1.0",
    round: 3,
    stateHash: "9007199254740993",
    replayPayload: '{"schema_version":1}',
    updatedAt: "2026-09-06T12:00:00.000Z",
    ...overrides,
  };
}

function seedBothLegacies(storage: StorageLike, checkpoint: Record<string, unknown> | null = null): void {
  storage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      ...defaultAppState(),
      collections: [legacyAppCollection(HASH_A, "Pack A"), legacyAppCollection("short-hash", "Broken")],
      selectedCollectionHash: HASH_A,
    }),
  );
  storage.setItem(
    LEGACY_CLIENT_KEY,
    JSON.stringify({
      version: 1,
      collections: [
        { id: "pack-b", name: "Pack B", version: "2.0.0", units: 8, traits: 3, hash: HASH_B, status: "ready" },
        { id: "bad", name: "Bad", version: "1", units: 1, traits: 1, hash: "short", status: "ready" },
      ],
      preferences: { reducedMotion: false, highContrast: false },
      profile: { displayName: "Lucas", handle: "@local", createdAt: "2026-01-01" },
      recentMatch: null,
      replays: [
        {
          id: "replay-1",
          name: "Valid replay",
          collectionId: "pack-b",
          collectionName: "Pack B",
          result: "victory",
          round: 4,
          duration: "02:10",
          createdAt: "2026-09-04",
          hash: "d".repeat(64),
          payload: '{"schema_version":1}',
        },
      ],
      inProgressMatch: checkpoint ?? clientCheckpoint(),
    }),
  );
}

test("canonical migration reads both legacy keys and preserves valid records", () => {
  const storage = memoryStorage();
  seedBothLegacies(storage);
  const { state, report } = migrateStorage(storage);
  assert.equal(state.version, 2);
  assert.equal(report.legacyApp, true);
  assert.equal(report.legacyClient, true);
  assert.deepEqual(
    state.collections.map((c) => c.modHash).sort(),
    [HASH_A, HASH_B],
  );
  assert.equal(state.replays.length, 1);
  assert.equal(state.replays[0]?.id, "replay-1");
  assert.equal(state.inProgressMatch?.stateHash, "9007199254740993");
  assert.equal(report.dropped.collections, 2);
  /* Migration is a pure read: legacy keys stay untouched. */
  assert.notEqual(storage.getItem(STORAGE_KEY), null);
  assert.notEqual(storage.getItem(LEGACY_CLIENT_KEY), null);
});

test("stateHash above 2^53 and u64 max are valid decimal strings", () => {
  assert.equal(parseDecimalU64("9007199254740993"), "9007199254740993");
  assert.equal(parseDecimalU64(U64_MAX_DECIMAL), U64_MAX_DECIMAL);
  assert.equal(isStrictId("match-1"), true);
  assert.equal(isHash64Hex(HASH_A), true);
  const storage = memoryStorage();
  seedBothLegacies(storage, clientCheckpoint({ stateHash: U64_MAX_DECIMAL }));
  assert.equal(loadCanonicalState(storage).inProgressMatch?.stateHash, U64_MAX_DECIMAL);
});

test("stateHash overflow is rejected without dropping sibling records", () => {
  assert.equal(parseDecimalU64("18446744073709551616"), null);
  assert.equal(parseDecimalU64("99999999999999999999999"), null);
  assert.equal(parseDecimalU64("12x"), null);
  const storage = memoryStorage();
  seedBothLegacies(storage, clientCheckpoint({ stateHash: "18446744073709551616" }));
  const { state, report } = migrateStorage(storage);
  assert.equal(state.inProgressMatch, null);
  assert.equal(report.dropped.checkpoint, true);
  assert.equal(state.collections.length, 2);
  assert.equal(state.replays.length, 1);
});

test("oversized replay payloads are rejected while valid siblings survive", () => {
  assert.equal(isReplayPayloadWithinLimits("x".repeat(MAX_REPLAY_JSON_BYTES + 1)), false);
  const tooMany = JSON.stringify({ commands: Array.from({ length: MAX_REPLAY_COMMANDS + 1 }, () => ({ player_id: 0, command: {} })) });
  assert.equal(isReplayPayloadWithinLimits(tooMany), false);
  const tooBigCommand = JSON.stringify({ commands: [{ player_id: 0, command: { type: "x".repeat(MAX_REPLAY_COMMAND_BYTES) } }] });
  assert.equal(isReplayPayloadWithinLimits(tooBigCommand), false);
  assert.equal(isReplayPayloadWithinLimits('{"schema_version":1}'), true);

  const storage = memoryStorage();
  seedBothLegacies(storage, clientCheckpoint({ replayPayload: "x".repeat(MAX_REPLAY_JSON_BYTES + 1) }));
  const raw = JSON.parse(storage.getItem(LEGACY_CLIENT_KEY) as string) as { replays: unknown[] };
  raw.replays.push({
    id: "replay-big",
    name: "Too big",
    collectionId: "pack-b",
    collectionName: "Pack B",
    result: "victory",
    round: 1,
    duration: "00:01",
    createdAt: "2026-09-04",
    hash: "e".repeat(64),
    payload: tooMany,
  });
  storage.setItem(LEGACY_CLIENT_KEY, JSON.stringify({ ...JSON.parse(storage.getItem(LEGACY_CLIENT_KEY) as string), replays: raw.replays }));
  const { state, report } = migrateStorage(storage);
  assert.equal(state.inProgressMatch, null);
  assert.equal(report.dropped.checkpoint, true);
  assert.equal(state.replays.length, 1);
  assert.equal(state.replays[0]?.id, "replay-1");
  assert.equal(report.dropped.replays, 1);
});

test("valid collection and replay survive next to invalid records", () => {
  const storage = memoryStorage();
  seedBothLegacies(storage);
  const state = loadCanonicalState(storage);
  assert.ok(state.collections.some((c) => c.modHash === HASH_A));
  assert.ok(state.collections.some((c) => c.modHash === HASH_B));
  assert.ok(!state.collections.some((c) => c.modHash === "short-hash" || c.modHash === "short"));
  assert.ok(state.replays.some((r) => r.id === "replay-1"));
});

test("canonical v2 round-trips and rejects invalid records on save", () => {
  const storage = memoryStorage();
  seedBothLegacies(storage);
  const migrated = loadCanonicalState(storage);
  saveCanonicalState(migrated, storage);
  assert.notEqual(storage.getItem(CANONICAL_STORAGE_KEY), null);
  const reloaded = loadCanonicalState(storage);
  assert.deepEqual(reloaded.collections, migrated.collections);
  assert.deepEqual(reloaded.inProgressMatch, migrated.inProgressMatch);
});

test("canonical state restores a bounded Workshop draft and drops malformed draft rows", () => {
  const storage = memoryStorage();
  const valid = {
    draft: {
      manifest: { id: "ember-lab", name: "Ember Lab", version: "1.0.0", api_version: "1.0.0" },
      units: [{ id: "scout", name: "Scout", cost: 1, traits: [] }],
      traits: [],
      abilities: [],
    },
    step: "units",
  };
  saveCanonicalState({ ...defaultCanonicalState(), workshopDraft: valid } as never, storage);
  assert.deepEqual((loadCanonicalState(storage) as { workshopDraft?: unknown }).workshopDraft, valid);

  storage.setItem(CANONICAL_STORAGE_KEY, JSON.stringify({
    ...defaultCanonicalState(),
    workshopDraft: { draft: { manifest: { id: "x" }, units: [{ id: "bad", name: "Bad", cost: 9 }], traits: [], abilities: [] }, step: "invalid" },
  }));
  assert.equal((loadCanonicalState(storage) as { workshopDraft?: unknown }).workshopDraft, null);
});

test("local metrics are versioned, opt-in, anonymous and remote collection stays disabled", () => {
  const storage = memoryStorage();
  assert.equal(LOCAL_METRICS_VERSION, 1);
  assert.deepEqual(LOCAL_METRIC_NAMES, [
    "time-to-first-match",
    "first-session-completion",
    "second-match",
    "mod-load-result",
    "replay",
    "onboarding",
    "combat-completion",
    "long-task",
  ]);
  assert.equal(recordLocalMetric("time-to-first-match", { value: 1200 }, storage), false);
  assert.equal(storage.getItem(LOCAL_METRICS_STORAGE_KEY), null);
  setLocalMetricsOptIn(true, storage);
  assert.equal(recordLocalMetric("time-to-first-match", { value: 1200 }, storage), true);
  assert.equal(recordLocalMetric("mod-load-result", { code: "invalid-pack" }, storage), true);
  const metrics = loadLocalMetrics(storage);
  assert.equal(metrics.version, LOCAL_METRICS_VERSION);
  assert.equal(metrics.optIn, true);
  assert.equal(metrics.remoteCollection, "disabled");
  assert.deepEqual(metrics.events.map((event) => event.name), ["time-to-first-match", "mod-load-result"]);
  assert.equal(metrics.events[0]?.value, 1200);
  assert.equal(metrics.events[1]?.code, "invalid-pack");
  assert.deepEqual(JSON.parse(exportLocalMetrics(storage)), metrics);
});

test("local metrics export is sanitized and opt-out erases retained events", () => {
  const storage = memoryStorage();
  setLocalMetricsOptIn(true, storage);
  recordLocalMetric("long-task", { value: 12, code: "x".repeat(300), extra: "ignored" }, storage);
  const metrics = loadLocalMetrics(storage);
  assert.equal(metrics.events.length, 1);
  assert.equal(metrics.events[0]?.code?.length, 64);
  assert.equal("extra" in (metrics.events[0] ?? {}), false);
  setLocalMetricsOptIn(false, storage);
  assert.equal(loadLocalMetrics(storage).events.length, 0);
  assert.equal(loadLocalMetrics(storage).optIn, false);
});

test("resetLocalData requires confirmation and clears state, metrics, cache and service-worker caches", async () => {
  const storage = memoryStorage({
    [CANONICAL_STORAGE_KEY]: JSON.stringify({ version: 2 }),
    [STORAGE_KEY]: JSON.stringify(defaultAppState()),
    [LEGACY_CLIENT_KEY]: JSON.stringify({ collections: [] }),
  });
  setLocalMetricsOptIn(true, storage);
  recordLocalMetric("onboarding", { code: "complete" }, storage);
  const deletedDatabases: string[] = [];
  const deletedCaches: string[] = [];
  const serviceWorkerMessages: unknown[] = [];
  const result = await resetLocalData({
    storage,
    confirm: () => true,
    indexedDb: { deleteDatabase: async (name) => { deletedDatabases.push(name); } },
    cacheStorage: { keys: async () => ["tft-modular-shell-v3", "other-cache"], delete: async (name) => { deletedCaches.push(name); return true; } },
    serviceWorker: { postMessage: (message) => { serviceWorkerMessages.push(message); } },
  });
  assert.equal(result.confirmed, true);
  assert.deepEqual(loadCanonicalState(storage), defaultCanonicalState());
  assert.equal(loadLocalMetrics(storage).events.length, 0);
  assert.deepEqual(deletedDatabases, ["tft-mod-cache"]);
  assert.deepEqual(deletedCaches, ["tft-modular-shell-v3", "other-cache"]);
  assert.deepEqual(serviceWorkerMessages, [{ type: "PURGE", confirm: true }]);
});
