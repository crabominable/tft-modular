import test from "node:test";
import assert from "node:assert/strict";
import { ClientStore, type StorageLike } from "./store.ts";
import { CANONICAL_STORAGE_KEY, LEGACY_CLIENT_KEY, MAX_REPLAY_JSON_BYTES } from "./persistence.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function memoryStorage(seed?: Record<string, string>): StorageLike {
  const data = new Map<string, string>(Object.entries(seed ?? {}));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, removeItem: (key) => { data.delete(key); } };
}

function packB() {
  return { id: "pack-b", name: "Pack B", version: "2.0.0", units: 8, traits: 3, hash: HASH_B, status: "ready" as const };
}

function checkpoint() {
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
  };
}

function seedLegacyClient(storage: StorageLike): void {
  storage.setItem(
    LEGACY_CLIENT_KEY,
    JSON.stringify({
      version: 1,
      collections: [
        { ...packB() },
        { id: "bad", name: "Bad", version: "1", units: 1, traits: 1, hash: "short", status: "ready" },
      ],
      preferences: { reducedMotion: true, highContrast: false },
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
      inProgressMatch: checkpoint(),
    }),
  );
}

test("ClientStore persists collections and preferences through canonical v2", () => {
  const store = new ClientStore(memoryStorage());
  assert.equal(store.collections().length, 0);
  store.addCollection({ id: "new-pack", name: "New Pack", version: "1.0.0", units: 4, traits: 2, hash: HASH_A, status: "ready" });
  store.setPreference("reducedMotion", true);
  const rehydrated = new ClientStore(store.storage);
  assert.equal(rehydrated.collections().length, 1);
  assert.equal(rehydrated.collections()[0]?.name, "New Pack");
  assert.equal(rehydrated.collections()[0]?.hash, HASH_A);
  assert.equal(rehydrated.preference("reducedMotion"), true);
  assert.notEqual(store.storage.getItem(CANONICAL_STORAGE_KEY), null);
});

test("ClientStore can refresh state written by a sibling store instance", () => {
  const storage = memoryStorage();
  const shellStore = new ClientStore(storage);
  const matchStore = new ClientStore(storage);
  matchStore.addReplay({ id: "match-shared", name: "Shared result", collectionId: "pack-b", collectionName: "Pack B", result: "defeat", round: 1, duration: "local", createdAt: "2026-09-11", hash: HASH_B, packHash: HASH_B, payload: "{\"schema_version\":1}" });
  assert.equal(shellStore.replayById("match-shared"), undefined);
  shellStore.refresh();
  assert.equal(shellStore.replayById("match-shared")?.id, "match-shared");
});

test("ClientStore repairs corrupt legacy state and never deletes legacy keys", () => {
  const storage = memoryStorage();
  storage.setItem(LEGACY_CLIENT_KEY, "not-json");
  const store = new ClientStore(storage);
  assert.equal(store.collections().length, 0);
  assert.equal(store.inProgressMatch(), null);
  assert.equal(storage.getItem(LEGACY_CLIENT_KEY), "not-json");
});

test("one instance migrates legacy state, the next opens v2 without legacy keys", () => {
  const storage = memoryStorage();
  seedLegacyClient(storage);
  const first = new ClientStore(storage);
  assert.equal(first.collections().length, 1);
  assert.equal(first.collections()[0]?.id, "pack-b");
  assert.equal(first.collections()[0]?.hash, HASH_B);
  assert.equal(first.preference("reducedMotion"), true);
  assert.equal(first.replays().length, 1);
  assert.equal(first.replays()[0]?.id, "replay-1");
  assert.equal(first.inProgressMatch()?.stateHash, "9007199254740993");
  /* Migration is a pure read: the legacy key stays untouched and v2 is written. */
  assert.notEqual(storage.getItem(LEGACY_CLIENT_KEY), null);
  assert.notEqual(storage.getItem(CANONICAL_STORAGE_KEY), null);

  storage.removeItem(LEGACY_CLIENT_KEY);
  const second = new ClientStore(storage);
  assert.equal(second.collections().length, 1);
  assert.equal(second.collections()[0]?.id, "pack-b");
  assert.equal(second.replays()[0]?.id, "replay-1");
  assert.deepEqual(second.inProgressMatch(), first.inProgressMatch());
});

test("selection, replay and checkpoint round-trip through v2", () => {
  const storage = memoryStorage();
  const store = new ClientStore(storage);
  store.addCollection({ id: "pack-a", name: "Pack A", version: "1.0.0", units: 12, traits: 4, hash: HASH_A, status: "ready" });
  store.addCollection(packB());
  store.selectCollection("pack-b");
  assert.equal(store.selectedCollectionHash(), HASH_B);
  store.addReplay({ id: "replay-9", name: "Nona", collectionId: "pack-b", collectionName: "Pack B", result: "victory", round: 4, duration: "02:10", createdAt: "2026-09-04", hash: "e".repeat(64), packHash: HASH_B, payload: '{"schema_version":1}' });
  store.setInProgressMatch(checkpoint());

  const rehydrated = new ClientStore(storage);
  assert.equal(rehydrated.selectedCollectionHash(), HASH_B);
  assert.equal(rehydrated.replays()[0]?.packHash, HASH_B);
  assert.deepEqual(rehydrated.inProgressMatch(), checkpoint());

  rehydrated.selectCollection("unknown-pack");
  assert.equal(rehydrated.selectedCollectionHash(), null);
});

test("invalid input never clobbers a valid canonical record", () => {
  const storage = memoryStorage();
  seedLegacyClient(storage);
  const before = storage.getItem(LEGACY_CLIENT_KEY);
  const store = new ClientStore(storage);
  const validCheckpoint = store.inProgressMatch();
  assert.ok(validCheckpoint);

  store.addCollection({ id: "short-pack", name: "Short", version: "1.0.0", units: 1, traits: 1, hash: "short", status: "ready" });
  store.setInProgressMatch({ ...checkpoint(), stateHash: "18446744073709551616" });
  store.setInProgressMatch({ ...checkpoint(), collectionHash: "pack-hash" });
  store.addReplay({ id: "replay-big", name: "Too big", collectionId: "pack-b", collectionName: "Pack B", result: "victory", round: 1, duration: "00:01", createdAt: "2026-09-04", hash: "f".repeat(64), payload: "x".repeat(MAX_REPLAY_JSON_BYTES + 1) });
  store.setRecentMatch({ id: "room-x", collectionId: "no-such-pack", collectionName: "X", phase: "combat", updatedAt: "2026-09-04" });

  assert.equal(store.collections().length, 1);
  assert.deepEqual(store.inProgressMatch(), validCheckpoint);
  assert.equal(store.replays().length, 1);
  assert.equal(store.replays()[0]?.id, "replay-1");
  assert.equal(store.recentMatch(), null);

  const rehydrated = new ClientStore(storage);
  assert.deepEqual(rehydrated.inProgressMatch(), validCheckpoint);
  assert.equal(rehydrated.collections().length, 1);
  assert.equal(rehydrated.replays().length, 1);
  /* Legacy keys are never auto-deleted by mutations. */
  assert.equal(storage.getItem(LEGACY_CLIENT_KEY), before);
});

test("completed replay clears only its matching in-progress checkpoint", () => {
  const storage = memoryStorage();
  const store = new ClientStore(storage);
  store.setInProgressMatch(checkpoint());
  store.addReplay({ id: "other", name: "Other", collectionId: "pack-b", collectionName: "Pack B", result: "victory", round: 1, duration: "local", createdAt: "now", hash: "1" });
  assert.ok(store.inProgressMatch());
  store.addReplay({ id: "match-1", name: "Match", collectionId: "pack-b", collectionName: "Pack B", result: "victory", round: 3, duration: "local", createdAt: "now", hash: "1234" });
  assert.equal(store.inProgressMatch(), null);
});

test("ClientStore drops malformed in-progress checkpoints instead of crashing", () => {
  const storage = memoryStorage();
  storage.setItem(LEGACY_CLIENT_KEY, JSON.stringify({ version: 1, collections: [], preferences: {}, inProgressMatch: { id: "bad" } }));
  assert.equal(new ClientStore(storage).inProgressMatch(), null);
});
