import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { MAX_PACK_BYTES, MAX_PACK_PATH_LENGTH, validatePluginBundle } from "./browser.ts";
import { hashCanonicalPack } from "./browser.ts";
import { loadPackFromZip } from "./load.ts";
import {
  loadBundleFromCache,
  loadBundleFromUrl,
  loadBundleFromZipBytes,
  loadDefaultReference,
  fetchWithTimeout,
  cacheBundleBestEffort,
} from "../../client-ui/src/modLoad.ts";
import { validateCachedBundle } from "../../client-ui/src/modCache.ts";

function validBundle() {
  return {
    manifest: { id: "url_pack", name: "URL Pack", version: "0.1.0", api_version: "1.0.0" },
    units: [],
    traits: [],
    abilities: [],
  };
}

test("aborts a pack request that exceeds the client timeout", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => await new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  try {
    await assert.rejects(fetchWithTimeout("https://packs.invalid/hanging.zip", undefined, 5), /exceeded/i);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("keeps a valid pack playable when local cache quota rejects the write", async () => {
  const warnings: string[] = [];
  const cached = await cacheBundleBestEffort(
    async () => { throw new Error("QuotaExceededError"); },
    (error) => warnings.push(error.message),
  );
  assert.equal(cached, false);
  assert.deepEqual(warnings, ["QuotaExceededError"]);
});

function fakeIndexedDb(records = new Map<string, unknown>(), oldVersion = 2) {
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
              const key = records.keys().next().value as string | undefined;
              const cursor = key === undefined ? null : {
                primaryKey: key,
                value: records.get(key),
                continue: () => undefined,
              };
              request.result = cursor;
              request.onsuccess?.({ target: { result: cursor } });
            });
            return request;
          },
          delete: (key: string) => records.delete(key),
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
          onupgradeneeded?: (event: unknown) => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = { result: fakeDb, transaction: fakeDb.transaction() };
        queueMicrotask(() => {
          request.onupgradeneeded?.({ oldVersion });
          queueMicrotask(() => request.onsuccess?.());
        });
        return request;
      },
    } as unknown as IDBFactory,
  };
}

test("reports URL failures with the endpoint and status", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("missing", { status: 503 });
  try {
    await assert.rejects(
      loadBundleFromUrl("https://packs.invalid/missing.json"),
      /PackFetchFailed.*503/i,
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("cancels non-OK URL response bodies without masking the status error", async () => {
  let canceled = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    statusText: "Service Unavailable",
    body: {
      cancel: async () => {
        canceled = true;
        throw new Error("cancel failed");
      },
    },
  } as unknown as Response);
  try {
    await assert.rejects(
      loadBundleFromUrl("https://packs.invalid/down.json"),
      (error) => error instanceof Error && /PackFetchFailed.*503/.test(error.message),
    );
    assert.equal(canceled, true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("cancels non-OK default response bodies without masking the status error", async () => {
  let canceled = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    body: {
      cancel: async () => {
        canceled = true;
        throw new Error("cancel failed");
      },
    },
  } as unknown as Response);
  try {
    await assert.rejects(
      loadDefaultReference(),
      (error) => error instanceof Error && /Failed to fetch \/reference-mod\.json \(503\)/.test(error.message),
    );
    assert.equal(canceled, true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("rejects malformed URL expected hashes before using the network", async () => {
  let fetched = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetched = true;
    throw new Error("network should not be used");
  };
  try {
    await assert.rejects(
      loadBundleFromUrl("https://packs.invalid/malformed.zip", "mod:"),
      /InvalidHash/,
    );
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("rejects malformed ZIP expected hashes before checking payload size", async () => {
  await assert.rejects(
    loadBundleFromZipBytes(new Uint8Array(MAX_PACK_BYTES + 1), "mod:"),
    /InvalidHash/,
  );
});

test("rejects runtime-invalid URL and cache hashes with InvalidHash", async () => {
  let fetched = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetched = true;
    throw new Error("network should not be used");
  };
  try {
    for (const hash of [null, 42, {}, []]) {
      await assert.rejects(
        loadBundleFromUrl("https://packs.invalid/runtime-invalid.zip", hash as never),
        /InvalidHash/,
      );
      await assert.rejects(loadBundleFromCache(hash as never), /InvalidHash/);
    }
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("revalidates cached bundles and rejects tampered content", async () => {
  const bundle = { ...validBundle(), modHash: "0".repeat(64) };
  const result = await validateCachedBundle(bundle, bundle.modHash);
  assert.equal(result, null);
  assert.equal((await validatePluginBundle(bundle)).ok, false);
});

test("recomputes content hash and rejects a valid-but-tampered cached bundle", async () => {
  const enc = new TextEncoder();
  const files = new Map([
    ["manifest.json", enc.encode(JSON.stringify(validBundle().manifest))],
  ]);
  const semantic = await validatePluginBundle(validBundle());
  assert.equal(semantic.ok, true);
  if (!semantic.ok) return;
  const contentHash = await hashCanonicalPack(files);
  const tampered = {
    ...validBundle(),
    manifest: { ...validBundle().manifest, name: "Tampered but valid" },
  };

  const result = await validateCachedBundle(
    tampered,
    contentHash,
    "content",
    contentHash,
    files,
  );
  assert.equal(result, null);
});

test("rejects a content cache record whose key disagrees with its files", async () => {
  const enc = new TextEncoder();
  const files = new Map([
    ["manifest.json", enc.encode(JSON.stringify(validBundle().manifest))],
  ]);
  const contentHash = await hashCanonicalPack(files);
  const forgedKey = "b".repeat(64);

  const result = await validateCachedBundle(
    validBundle(),
    forgedKey,
    "content",
    forgedKey,
    files,
  );
  assert.equal(result, null);
  assert.notEqual(contentHash, forgedKey);
});

test("rejects ZIP expected-hash mismatches before writing the cache", async () => {
  const enc = new TextEncoder();
  const zipped = zipSync({
    "manifest.json": enc.encode(JSON.stringify(validBundle().manifest)),
  });
  let writes = 0;
  const previousIndexedDb = globalThis.indexedDB;
  const fakeDb = {
    objectStoreNames: { contains: () => false },
    createObjectStore: () => undefined,
    transaction: () => ({
      objectStore: () => ({
        get: () => {
          const request: { onsuccess?: () => void; onerror?: () => void; result?: unknown } = {};
          queueMicrotask(() => request.onsuccess?.());
          return request;
        },
        put: () => {
          writes += 1;
          const request: { onsuccess?: () => void; onerror?: () => void } = {};
          queueMicrotask(() => request.onsuccess?.());
          return request;
        },
      }),
    }),
    close: () => undefined,
  };
  globalThis.indexedDB = {
    open: () => {
      const request: {
        result?: typeof fakeDb;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
        onerror?: () => void;
      } = { result: fakeDb };
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  } as unknown as IDBFactory;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(zipped);
  try {
    await assert.rejects(
      loadBundleFromUrl("https://packs.invalid/missing.zip", "f".repeat(64)),
      /HashMismatch/i,
    );
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("accepts semantic expectedHash for ZIP and preserves semantic cache lookup", async () => {
  const enc = new TextEncoder();
  const zipped = zipSync({
    "manifest.json": enc.encode(JSON.stringify(validBundle().manifest)),
  });
  const semanticResult = await validatePluginBundle(validBundle());
  assert.equal(semanticResult.ok, true);
  if (!semanticResult.ok) return;

  const previousIndexedDb = globalThis.indexedDB;
  const db = fakeIndexedDb();
  globalThis.indexedDB = db.factory;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network should not be used for a semantic cache alias");
  };
  try {
    const loaded = await loadBundleFromZipBytes(zipped, semanticResult.modHash);
    assert.equal(loaded.modHash, semanticResult.modHash);
    const cached = await loadBundleFromUrl(
      "https://packs.invalid/semantic-alias.zip",
      `mod:${semanticResult.modHash.toUpperCase()}`,
    );
    assert.equal(cached.fromCache, true);
    assert.equal(cached.bundle.modHash, semanticResult.modHash);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("accepts full content expectedHash for ZIP", async () => {
  const enc = new TextEncoder();
  const zipped = zipSync({
    "manifest.json": enc.encode(JSON.stringify(validBundle().manifest)),
  });
  const loadedPack = await loadPackFromZip(zipped);
  assert.equal(loadedPack.ok, true);
  if (!loadedPack.ok || !loadedPack.contentHash) return;

  const previousIndexedDb = globalThis.indexedDB;
  globalThis.indexedDB = fakeIndexedDb().factory;
  try {
    const loaded = await loadBundleFromZipBytes(zipped, loadedPack.contentHash);
    assert.equal(loaded.modHash, loadedPack.modHash);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("accepts semantic expectedHash for JSON URL bundles", async () => {
  const semanticResult = await validatePluginBundle(validBundle());
  assert.equal(semanticResult.ok, true);
  if (!semanticResult.ok) return;
  const previousIndexedDb = globalThis.indexedDB;
  globalThis.indexedDB = fakeIndexedDb().factory;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify(validBundle()), {
      headers: { "content-type": "application/json" },
    });
  try {
    const loaded = await loadBundleFromUrl(
      "https://packs.invalid/semantic.json",
      semanticResult.modHash,
    );
    assert.equal(loaded.fromCache, false);
    assert.equal(loaded.bundle.modHash, semanticResult.modHash);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("rejects oversized default reference JSON before arrayBuffer parsing", async () => {
  let parsed = false;
  const oversized = new Uint8Array(MAX_PACK_BYTES + 1);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    headers: new Headers(),
    arrayBuffer: async () => oversized.buffer,
    json: async () => {
      parsed = true;
      throw new Error("JSON parser should not run");
    },
  } as unknown as Response);
  try {
    await assert.rejects(loadDefaultReference(), /PackTooLarge/);
    assert.equal(parsed, false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("rejects oversized default reference JSON while streaming before parsing", async () => {
  let parsed = false;
  let canceled = false;
  let released = false;
  const oversized = new Uint8Array(MAX_PACK_BYTES + 1);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => ({ done: false, value: oversized }),
        cancel: async () => {
          canceled = true;
        },
        releaseLock: () => {
          released = true;
        },
      }),
    },
    json: async () => {
      parsed = true;
      throw new Error("JSON parser should not run");
    },
  } as unknown as Response);
  try {
    await assert.rejects(loadDefaultReference(), /PackTooLarge/);
    assert.equal(parsed, false);
    assert.equal(canceled, true);
    assert.equal(released, true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("cancels an oversized response body reported by content-length", async () => {
  let canceled = false;
  let cancelReason: unknown;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    headers: new Headers({ "content-length": String(MAX_PACK_BYTES + 1) }),
    body: {
      cancel: async (reason?: unknown) => {
        canceled = true;
        cancelReason = reason;
        throw new Error("cancel failed");
      },
    },
  } as unknown as Response);
  try {
    await assert.rejects(loadDefaultReference(), /PackTooLarge/);
    assert.equal(canceled, true);
    assert.match(String(cancelReason), /PackTooLarge/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("preserves streamed PackTooLarge when reader cancellation rejects", async () => {
  let released = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => ({ done: false, value: new Uint8Array(MAX_PACK_BYTES + 1) }),
        cancel: async () => {
          throw new Error("cancel failed");
        },
        releaseLock: () => {
          released = true;
        },
      }),
    },
  } as unknown as Response);
  try {
    await assert.rejects(loadDefaultReference(), /PackTooLarge/);
    assert.equal(released, true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("preserves the original streamed read error when reader cancellation rejects", async () => {
  let released = false;
  const readError = new Error("stream read failed");
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => {
          throw readError;
        },
        cancel: async () => {
          throw new Error("cancel failed");
        },
        releaseLock: () => {
          released = true;
        },
      }),
    },
  } as unknown as Response);
  try {
    await assert.rejects(loadDefaultReference(), (error) => error === readError);
    assert.equal(released, true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("rejects malformed cache hashes before lookup or validation", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  let opened = false;
  globalThis.indexedDB = {
    open: () => {
      opened = true;
      throw new Error("malformed cache hash reached IndexedDB");
    },
  } as unknown as IDBFactory;
  try {
    assert.equal(await validateCachedBundle(validBundle(), " "), null);
    assert.equal(await validateCachedBundle(validBundle(), "not-a-sha256"), null);
    const { getCachedMod, putCachedMod } = await import("../../client-ui/src/modCache.ts");
    assert.equal(await getCachedMod("not-a-sha256"), null);
    await assert.rejects(loadBundleFromCache(" "), /InvalidHash/);
    await assert.rejects(putCachedMod(" ", validBundle()), /InvalidHash|CacheRejected/);
    await assert.rejects(putCachedMod("not-a-sha256", validBundle()), /InvalidHash|CacheRejected/);
    assert.equal(opened, false);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});

test("rejects oversized cached file maps before hashing", async () => {
  const files = new Map<string, Uint8Array>();
  for (let index = 0; index < 1025; index++) files.set(`notes/${index}.txt`, new Uint8Array([1]));
  const result = await validateCachedBundle(
    validBundle(),
    "0".repeat(64),
    "content",
    "0".repeat(64),
    files,
  );
  assert.equal(result, null);
});

test("rejects cached file maps with overlong paths before hashing", async () => {
  const files = new Map<string, Uint8Array>([
    [`${"x".repeat(MAX_PACK_PATH_LENGTH + 1)}.txt`, new Uint8Array([1])],
  ]);
  const result = await validateCachedBundle(
    validBundle(),
    "0".repeat(64),
    "content",
    "0".repeat(64),
    files,
  );
  assert.equal(result, null);
});

test("rejects oversized persisted content files before hashing", async () => {
  const files = new Map<string, Uint8Array>([
    ["notes.bin", new Uint8Array(MAX_PACK_BYTES + 1)],
  ]);
  const result = await validateCachedBundle(
    validBundle(),
    "0".repeat(64),
    "content",
    "0".repeat(64),
    files,
  );
  assert.equal(result, null);
});

test("migration removes pre-content cache records without persisted files", async () => {
  const legacyHash = "a".repeat(64);
  const records = new Map<string, unknown>([
    [`mod:${legacyHash}`, {
      bundle: validBundle(),
      hashKind: "content",
      semanticHash: "0".repeat(64),
      contentHash: "1".repeat(64),
    }],
  ]);
  const previousIndexedDb = globalThis.indexedDB;
  globalThis.indexedDB = fakeIndexedDb(records, 1).factory;
  try {
    const { getCachedMod } = await import("../../client-ui/src/modCache.ts");
    assert.equal(await getCachedMod(legacyHash), null);
    assert.equal(records.has(`mod:${legacyHash}`), false);
  } finally {
    globalThis.indexedDB = previousIndexedDb;
  }
});
