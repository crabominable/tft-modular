// @ts-ignore
import test from "node:test";
// @ts-ignore
import assert from "node:assert/strict";
import {
  CACHE_BUDGET_BYTES,
  planCacheEviction,
  type CacheEntryMetadata,
  getCachedContentRecord,
  retrieveCachedContentRecord,
  getCachedRecord,
  putCachedContentRecord,
  putCachedMod,
  getCachedMod,
  hashCanonicalPack,
  type ValidatedContentRecord,
} from "./modCache.ts";
import type { PluginBundle } from "./types.ts";

const hash = (digit: string): string => digit.repeat(64);

function entry(hashValue: string, sizeBytes: number, lastAccessedAt: number, options: Partial<CacheEntryMetadata> = {}): CacheEntryMetadata {
  return { hash: hashValue, sizeBytes, lastAccessedAt, pinned: false, ...options };
}

test("cache eviction uses aggregate budget and removes least-recently-used unprotected entries", () => {
  const entries = [
    entry(hash("1"), CACHE_BUDGET_BYTES - 100, 1),
    entry(hash("2"), 80, 2),
    entry(hash("3"), 80, 3),
  ];

  const plan = planCacheEviction(entries, { hash: hash("4"), sizeBytes: 150 });

  assert.deepEqual(plan.evict, [hash("1")]);
  assert.equal(plan.totalBytesAfter, 310);
  assert.equal(plan.diagnostic.reason, "budget");
});

test("cache eviction protects pinned, selected and checkpoint hashes and reports quota diagnostics", () => {
  const entries = [
    entry(hash("1"), CACHE_BUDGET_BYTES - 100, 1, { pinned: true }),
    entry(hash("2"), 80, 2, { selected: true }),
    entry(hash("3"), 80, 3, { checkpoint: true }),
  ];

  const plan = planCacheEviction(entries, { hash: hash("4"), sizeBytes: 150 });

  assert.deepEqual(plan.evict, []);
  assert.equal(plan.diagnostic.reason, "protected-quota");
  assert.match(plan.diagnostic.message, /selected|checkpoint|pinned/i);
  assert.deepEqual(plan.diagnostic.protectedHashes.sort(), [hash("1"), hash("2"), hash("3")].sort());
});

test("cache eviction updates an existing entry without evicting itself", () => {
  const target = hash("1");
  const entries = [entry(target, 100, 1), entry(hash("2"), CACHE_BUDGET_BYTES - 50, 2)];
  const plan = planCacheEviction(entries, { hash: target, sizeBytes: 200 });

  assert.deepEqual(plan.evict, [hash("2")]);
  assert.equal(plan.totalBytesAfter, 200);
});

// =========================================================================
// Tests for safe content-backed cache record retrieval (getCachedContentRecord)
// =========================================================================

function minimalManifest(id = "test_mod", name = "Test Mod") {
  return {
    id,
    name,
    version: "0.1.0",
    api_version: "1.0.0",
  };
}

function createValidFiles(name = "Test Mod", extraFiles: Record<string, Uint8Array> = {}): {
  files: Map<string, Uint8Array>;
  bundle: PluginBundle;
} {
  const enc = new TextEncoder();
  const manifest = minimalManifest("test_mod", name);
  const unit = {
    id: "u",
    name: "U",
    cost: 1,
    traits: ["t"],
    stats: { hp: 100, atk: 10, range: 1, attack_speed_milli: 500 },
  };
  const trait = {
    id: "t",
    name: "T",
    breakpoints: [{ min_units: 1, modifiers: [{ stat: "atk", amount: 1 }] }],
  };

  const files = new Map<string, Uint8Array>([
    ["manifest.json", enc.encode(JSON.stringify(manifest))],
    ["units/u.json", enc.encode(JSON.stringify(unit))],
    ["traits/t.json", enc.encode(JSON.stringify(trait))],
  ]);

  for (const [key, val] of Object.entries(extraFiles)) {
    files.set(key, val);
  }

  const bundle: PluginBundle = {
    manifest,
    units: [unit as any],
    traits: [trait as any],
    abilities: [],
  };

  return { files, bundle };
}

function fakeIndexedDb(
  records = new Map<string, unknown>(),
  options?: { enforceSyncCursor?: boolean; onContinue?: () => void },
) {
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => undefined,
    transaction: () => {
      const tx: {
        oncomplete?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        objectStore: () => unknown;
      } = {
        objectStore: () => ({
          get: (key: string) => {
            const request: { onsuccess?: () => void; onerror?: () => void; result?: unknown } = {
              result: records.get(key),
            };
            queueMicrotask(() => request.onsuccess?.());
            return request;
          },
          put: (value: unknown, key: string) => {
            records.set(key, value);
            const request: { onsuccess?: () => void; onerror?: () => void } = {};
            queueMicrotask(() => {
              request.onsuccess?.();
              tx.oncomplete?.();
            });
            return request;
          },
          openCursor: () => {
            const request: { result?: unknown; onsuccess?: (event: unknown) => void } = {};
            queueMicrotask(() => {
              const entries = Array.from(records.entries());
              let idx = 0;
              let inOnsuccess = false;
              function step() {
                if (idx >= entries.length) {
                  request.result = null;
                  inOnsuccess = true;
                  try {
                    request.onsuccess?.({ target: { result: null } });
                  } finally {
                    inOnsuccess = false;
                  }
                  return;
                }
                const [key, value] = entries[idx++];
                const cursor = {
                  primaryKey: key,
                  key,
                  value,
                  continue: () => {
                    options?.onContinue?.();
                    if (options?.enforceSyncCursor && !inOnsuccess) {
                      throw new Error(
                        "TransactionInactiveError: cursor.continue() must be called synchronously inside onsuccess",
                      );
                    }
                    queueMicrotask(step);
                  },
                };
                request.result = cursor;
                inOnsuccess = true;
                try {
                  request.onsuccess?.({ target: { result: cursor } });
                } finally {
                  inOnsuccess = false;
                }
              }
              step();
            });
            return request;
          },
          delete: (key: string) => records.delete(key),
          getAll: () => {
            const request: { result?: unknown; onsuccess?: () => void } = {
              result: Array.from(records.values()),
            };
            queueMicrotask(() => request.onsuccess?.());
            return request;
          },
          getAllKeys: () => {
            const request: { result?: unknown; onsuccess?: () => void } = {
              result: Array.from(records.keys()),
            };
            queueMicrotask(() => request.onsuccess?.());
            return request;
          },
        }),
      };
      return tx;
    },
    close: () => undefined,
  };
  return {
    records,
    factory: {
      open: () => {
        const request: {
          result?: typeof fakeDb;
          transaction?: unknown;
          onupgradeneeded?: () => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = { result: fakeDb, transaction: fakeDb.transaction() };
        queueMicrotask(() => {
          request.onsuccess?.();
        });
        return request;
      },
    } as unknown as IDBFactory,
  };
}

test("retrieves a valid content-backed record by contentHash", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);

    await putCachedContentRecord({ bundle, files, contentHash });

    const retrieved = await getCachedContentRecord(contentHash);
    assert.notEqual(retrieved, null);
    assert.equal(retrieved!.contentHash, contentHash);
    assert.match(retrieved!.semanticHash, /^[0-9a-f]{64}$/);
    assert.equal(retrieved!.bundle.manifest.id, "test_mod");
    assert.equal(retrieved!.files.has("manifest.json"), true);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("retrieves a valid content-backed record by semantic modHash", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);

    await putCachedContentRecord({ bundle, files, contentHash });

    const byContent = await getCachedContentRecord(contentHash);
    assert.notEqual(byContent, null);
    const semanticHash = byContent!.semanticHash;

    const retrieved = await getCachedContentRecord(semanticHash);
    assert.notEqual(retrieved, null);
    assert.equal(retrieved!.contentHash, contentHash);
    assert.equal(retrieved!.semanticHash, semanticHash);
    assert.equal(retrieved!.bundle.manifest.id, "test_mod");
    assert.equal(retrieved!.files.has("manifest.json"), true);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("returns cloned files so mutating returned files does not mutate cached files", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);
    await putCachedContentRecord({ bundle, files });

    const record1 = await getCachedContentRecord(contentHash);
    assert.notEqual(record1, null);

    const originalByte = record1!.files.get("manifest.json")![0];
    record1!.files.get("manifest.json")![0] = 0xff;
    record1!.files.delete("units/u.json");

    const record2 = await getCachedContentRecord(contentHash);
    assert.notEqual(record2, null);
    assert.equal(record2!.files.has("units/u.json"), true);
    assert.equal(record2!.files.get("manifest.json")![0], originalByte);
    assert.notEqual(record1!.files, record2!.files);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("returns cloned bundle so mutating returned bundle does not corrupt cached bundle", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles("Original Name");
    const contentHash = await hashCanonicalPack(files);
    await putCachedContentRecord({ bundle, files });

    const record1 = await getCachedContentRecord(contentHash);
    assert.notEqual(record1, null);

    record1!.bundle.manifest.name = "Mutated Name";
    record1!.bundle.units.length = 0;

    const record2 = await getCachedContentRecord(contentHash);
    assert.notEqual(record2, null);
    assert.equal(record2!.bundle.manifest.name, "Original Name");
    assert.equal(record2!.bundle.units.length, 1);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("never returns ambiguous records when multiple records share semantic modHash", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const svg1 = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#111111"/></svg>',
    );
    const svg2 = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#222222"/></svg>',
    );
    const pack1 = createValidFiles("Same Name", {
      "assets/icon.svg": svg1,
    });
    const pack2 = createValidFiles("Same Name", {
      "assets/icon.svg": svg2,
    });

    const contentHash1 = await hashCanonicalPack(pack1.files);
    const contentHash2 = await hashCanonicalPack(pack2.files);
    assert.notEqual(contentHash1, contentHash2);

    await putCachedContentRecord({ bundle: pack1.bundle, files: pack1.files, contentHash: contentHash1 });
    await putCachedContentRecord({ bundle: pack2.bundle, files: pack2.files, contentHash: contentHash2 });

    const record1 = await getCachedContentRecord(contentHash1);
    assert.notEqual(record1, null);
    const record2 = await getCachedContentRecord(contentHash2);
    assert.notEqual(record2, null);
    assert.equal(record1!.semanticHash, record2!.semanticHash);

    // Querying by semanticHash is ambiguous because two distinct content records share it
    const ambiguous = await getCachedContentRecord(record1!.semanticHash);
    assert.equal(ambiguous, null);

    // Querying by exact contentHash remains unambiguous and succeeds
    assert.notEqual(await getCachedContentRecord(contentHash1), null);
    assert.notEqual(await getCachedContentRecord(contentHash2), null);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("never returns corrupt records when file bytes were tampered with", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);

    await putCachedContentRecord({ bundle, files, contentHash });

    // Tamper with files directly inside the database
    const storedRecord = store.get(`mod:${contentHash}`) as { files: Map<string, Uint8Array>; semanticHash: string };
    storedRecord.files.get("manifest.json")![0] = 0x00;

    assert.equal(await getCachedContentRecord(contentHash), null);
    assert.equal(await getCachedContentRecord(storedRecord.semanticHash), null);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("never returns corrupt records when declared contentHash does not match recomputed hash", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const realContentHash = await hashCanonicalPack(files);
    const forgedHash = "f".repeat(64);

    store.set(`mod:${forgedHash}`, {
      bundle,
      hashKind: "content",
      contentHash: forgedHash,
      semanticHash: "a".repeat(64),
      files,
    });

    assert.equal(await getCachedContentRecord(forgedHash), null);
    assert.equal(await getCachedContentRecord(realContentHash), null);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("never returns corrupt records when declared semanticHash does not match bundle semantic hash", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);
    const forgedSemanticHash = "e".repeat(64);

    store.set(`mod:${contentHash}`, {
      bundle,
      hashKind: "content",
      contentHash,
      semanticHash: forgedSemanticHash,
      files,
    });

    assert.equal(await getCachedContentRecord(contentHash), null);
    assert.equal(await getCachedContentRecord(forgedSemanticHash), null);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("never returns corrupt records when bundle does not match files", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);

    const tamperedBundle = {
      ...bundle,
      manifest: { ...bundle.manifest, name: "Tampered" },
    };

    store.set(`mod:${contentHash}`, {
      bundle: tamperedBundle,
      hashKind: "content",
      contentHash,
      semanticHash: "0".repeat(64),
      files,
    });

    assert.equal(await getCachedContentRecord(contentHash), null);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("never returns corrupt records when files map contains unsafe paths or invalid entries", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    files.set("../escape.txt", new Uint8Array([1, 2, 3]));
    const contentHash = await hashCanonicalPack(files);

    store.set(`mod:${contentHash}`, {
      bundle,
      hashKind: "content",
      contentHash,
      semanticHash: "0".repeat(64),
      files,
    });

    assert.equal(await getCachedContentRecord(contentHash), null);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("returns null for non-content-backed legacy records while getCachedMod still works", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);
    await putCachedContentRecord({ bundle, files, contentHash });
    const contentRecord = (await getCachedContentRecord(contentHash))!;
    const semanticHash = contentRecord.semanticHash;

    store.clear();
    await putCachedMod(semanticHash, bundle);

    // getCachedContentRecord requires content-backed records with files
    assert.equal(await getCachedContentRecord(semanticHash), null);

    // Existing getCachedMod still returns the bundle
    const legacyGet = await getCachedMod(semanticHash);
    assert.notEqual(legacyGet, null);
    assert.equal(legacyGet!.manifest.id, "test_mod");
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("handles malformed hash queries gracefully without throwing or opening DB", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  let opened = false;
  globalThis.indexedDB = {
    open: () => {
      opened = true;
      throw new Error("IndexedDB should not be opened for invalid hash");
    },
  } as unknown as IDBFactory;

  try {
    assert.equal(await getCachedContentRecord(""), null);
    assert.equal(await getCachedContentRecord("   "), null);
    assert.equal(await getCachedContentRecord("not-a-hash"), null);
    assert.equal(await getCachedContentRecord("0".repeat(63)), null);
    assert.equal(await getCachedContentRecord("z".repeat(64)), null);
    assert.equal(opened, false);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("supports 'mod:' prefix and case insensitivity on queries", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);
    await putCachedContentRecord({ bundle, files, contentHash });

    const hitByContent = await getCachedContentRecord(`MOD:${contentHash.toUpperCase()}`);
    assert.notEqual(hitByContent, null);
    assert.equal(hitByContent!.contentHash, contentHash);

    const hitBySemantic = await getCachedContentRecord(`mod:${hitByContent!.semanticHash.toUpperCase()}`);
    assert.notEqual(hitBySemantic, null);
    assert.equal(hitBySemantic!.semanticHash, hitByContent!.semanticHash);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("exports retrieveCachedContentRecord and getCachedRecord aliases", () => {
  assert.equal(retrieveCachedContentRecord, getCachedContentRecord);
  assert.equal(getCachedRecord, getCachedContentRecord);
});

test("putCachedMod with content hashKind stores a content-backed record", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();
  globalThis.indexedDB = fakeIndexedDb(store).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);

    await putCachedMod(contentHash, bundle, "content", files);

    const retrieved = await getCachedContentRecord(contentHash);
    assert.notEqual(retrieved, null);
    assert.equal(retrieved!.contentHash, contentHash);

    // Also getCachedMod returns the bundle for content records
    const bundleHit = await getCachedMod(contentHash);
    assert.notEqual(bundleHit, null);
    assert.equal(bundleHit!.manifest.id, "test_mod");
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("cursor iteration calls continue synchronously without depending on async work", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  const store = new Map<string, unknown>();

  let continueCalls = 0;
  globalThis.indexedDB = fakeIndexedDb(store, {
    enforceSyncCursor: true,
    onContinue: () => {
      continueCalls++;
    },
  }).factory;

  try {
    const { files, bundle } = createValidFiles();
    const contentHash = await hashCanonicalPack(files);

    // Seed multiple records to ensure cursor visits multiple entries
    await putCachedContentRecord({ bundle, files, contentHash });

    const otherFiles = new Map(files);
    otherFiles.set("extra.txt", new Uint8Array([1, 2, 3]));
    const otherContentHash = await hashCanonicalPack(otherFiles);
    await putCachedContentRecord({ bundle, files: otherFiles, contentHash: otherContentHash });

    const retrieved = await getCachedContentRecord(contentHash);
    assert.notEqual(retrieved, null);
    assert.equal(retrieved!.contentHash, contentHash);
    assert.ok(continueCalls >= 2, `expected at least 2 synchronous continue calls, got ${continueCalls}`);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});
