import test from "node:test";
import assert from "node:assert/strict";
import type { PluginBundle } from "../types.ts";
import { installValidatedCollection, type CollectionCache } from "../modLoad.ts";
import { ClientStore, type StorageLike } from "./store.ts";

const HASH = "a".repeat(64);

function storage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

function bundle(): PluginBundle {
  return {
    manifest: { id: "pack-a", name: "Pack A", version: "1.0.0", api_version: "1.0.0" },
    units: [],
    traits: [],
    abilities: [],
    modHash: HASH,
  };
}

function fakeCache(overrides: Partial<CollectionCache> = {}): CollectionCache & { entries: Map<string, PluginBundle> } {
  const entries = new Map<string, PluginBundle>();
  return {
    entries,
    get: async (hash) => entries.get(hash) ?? null,
    put: async (hash, value) => { entries.set(hash, value); },
    remove: async (hash) => { entries.delete(hash); },
    ...overrides,
  };
}

test("validated collection install commits cache and preserves selection/checkpoint through reload", async () => {
  const persisted = storage();
  const cache = fakeCache();
  const first = new ClientStore(persisted);
  const record = await installValidatedCollection(bundle(), "file", first, cache);

  assert.equal(record.modHash, HASH);
  assert.equal(first.selectedCollectionHash(), HASH);
  first.saveInProgressMatch({
    id: "match-1",
    collectionId: "pack-a",
    collectionName: "Pack A",
    collectionHash: HASH,
    engineVersion: "0.1.0",
    round: 2,
    stateHash: "42",
    replayPayload: '{"schema_version":1}',
    updatedAt: "2026-09-07T00:00:00.000Z",
  });

  const reloaded = new ClientStore(persisted);
  assert.equal(reloaded.selectedCollectionHash(), HASH);
  assert.equal(reloaded.collections()[0]?.id, "pack-a");
  assert.equal(reloaded.inProgressMatch()?.collectionHash, HASH);
  assert.deepEqual(cache.entries.get(HASH), bundle());
});

test("cache failure rolls back a partially staged bundle and leaves the store untouched", async () => {
  const store = new ClientStore(storage());
  const cache = fakeCache({
    put: async (hash, value) => {
      cache.entries.set(hash, value);
      throw new Error("quota");
    },
  });

  await assert.rejects(() => installValidatedCollection(bundle(), "file", store, cache), /quota/);
  assert.equal(cache.entries.size, 0);
  assert.equal(store.collections().length, 0);
  assert.equal(store.selectedCollectionHash(), null);
});

test("persistence failure rolls back only the newly staged cache entry", async () => {
  const cache = fakeCache();
  const store = { installCollection: () => false };

  await assert.rejects(() => installValidatedCollection(bundle(), "file", store, cache), /persist/i);
  assert.equal(cache.entries.size, 0);
});
