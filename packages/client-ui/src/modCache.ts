/**
 * Device-local IndexedDB cache for validated mod bundles.
 * Keys: `mod:<content-hash>`. Never rehosts remotely.
 */

import type { PluginBundle } from "./types.ts";
import * as Loader from "@tft/plugin-loader/browser";

export const hashCanonicalPack = Loader.hashCanonicalPack;
export const loadPackFromFiles = Loader.loadPackFromFiles;
export const isSafePackPath = Loader.isSafePackPath;
export const MAX_PACK_BYTES = Loader.MAX_PACK_BYTES ?? 15 * 1024 * 1024;
export const MAX_PACK_ENTRIES = (Loader as Record<string, any>).MAX_PACK_ENTRIES ?? 1024;
export const MAX_PACK_PATH_LENGTH = (Loader as Record<string, any>).MAX_PACK_PATH_LENGTH ?? 128;

export function normalizeExpectedHash(hash: unknown): string | undefined {
  if ((Loader as Record<string, any>).normalizeExpectedHash) {
    return (Loader as Record<string, any>).normalizeExpectedHash(hash);
  }
  if (hash === undefined) return undefined;
  if (typeof hash !== "string") {
    throw new Error("InvalidHash: expected hash must be a 64-character SHA-256 hex string");
  }
  const normalized = hash.trim().toLowerCase().replace(/^mod:/, "");
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error("InvalidHash: expected hash must be a 64-character SHA-256 hex string");
  }
  return normalized;
}

export const validateAssetFile = (Loader as Record<string, any>).validateAssetFile ?? function (path: string, size: number): string | null {
  if (!path.startsWith("assets/")) return null;
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  const allowed = (Loader as Record<string, any>).ALLOWED_ASSET_EXTS ?? [".png", ".jpg", ".jpeg", ".webp", ".svg", ".ogg", ".mp3", ".wav"];
  if (!allowed.includes(extension)) {
    return `UnsupportedAssetType: ${path}`;
  }
  if (!Number.isSafeInteger(size) || size < 0) {
    return `InvalidAssetSize: ${path}`;
  }
  const maxAssetBytes = (Loader as Record<string, any>).MAX_ASSET_BYTES ?? 2 * 1024 * 1024;
  if (size > maxAssetBytes) {
    return `AssetTooLarge: ${path} ${size} > MAX_ASSET_BYTES (${maxAssetBytes})`;
  }
  return null;
};

function canonicalize(value: unknown, isRoot = true): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, false));
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .filter((key) => !isRoot || key !== "modHash")
      .sort()
      .map((key) => [key, canonicalize(object[key], false)]),
  );
}

export async function hashCanonicalBundle(bundle: unknown): Promise<string> {
  if ((Loader as Record<string, any>).hashCanonicalBundle) {
    return (Loader as Record<string, any>).hashCanonicalBundle(bundle);
  }
  const canonical = JSON.stringify(canonicalize(bundle));
  if (canonical === undefined) throw new Error("InvalidBundle: not JSON data");
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto SHA-256 is required");
  const encoded = new TextEncoder().encode(canonical);
  const digest = await subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const validatePluginBundle = (Loader as Record<string, any>).validatePluginBundle ?? async function (
  data: unknown,
  options: { expectedHash?: string } = {},
) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, errors: ["InvalidBundle: expected an object"] };
  }
  const bundle = data as Record<string, any>;
  if (!bundle.manifest || typeof bundle.manifest !== "object") {
    return { ok: false, errors: ["InvalidManifest: expected an object"] };
  }
  if (!Array.isArray(bundle.units) || !Array.isArray(bundle.traits) || !Array.isArray(bundle.abilities)) {
    return { ok: false, errors: ["InvalidBundle: expected units, traits, abilities arrays"] };
  }

  const manifestResult = Loader.validateManifestJson(bundle.manifest);
  if (!manifestResult.ok) {
    return { ok: false, errors: manifestResult.errors };
  }

  for (let i = 0; i < bundle.units.length; i++) {
    const res = Loader.validateUnitJson(bundle.units[i]);
    if (!res.ok) return { ok: false, errors: res.errors };
  }

  for (let i = 0; i < bundle.traits.length; i++) {
    const res = Loader.validateTraitJson(bundle.traits[i]);
    if (!res.ok) return { ok: false, errors: res.errors };
  }

  for (let i = 0; i < bundle.abilities.length; i++) {
    const res = Loader.validateAbilityJson(bundle.abilities[i]);
    if (!res.ok) return { ok: false, errors: res.errors };
  }

  const modHash = await hashCanonicalBundle(bundle);
  let expected: string | undefined;
  try {
    expected = normalizeExpectedHash(options.expectedHash);
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
  }
  if (expected !== undefined && expected !== modHash) {
    return { ok: false, errors: [`HashMismatch: expected ${expected}, got ${modHash}`] };
  }
  if (typeof bundle.modHash === "string" && bundle.modHash) {
    let declared: string | undefined;
    try {
      declared = normalizeExpectedHash(bundle.modHash);
    } catch {
      return { ok: false, errors: ["InvalidHash: modHash must be 64-character SHA-256 hex string"] };
    }
    if (declared && declared !== modHash) {
      return { ok: false, errors: [`HashMismatch: declared ${declared}, got ${modHash}`] };
    }
  }

  return { ok: true, value: { ...bundle, modHash }, modHash };
};

const DB_NAME = "tft-mod-cache";
const DB_VERSION = 3;
const STORE = "mods";
export const CACHE_BUDGET_BYTES = 64 * 1024 * 1024;
const DEFAULT_PINNED_MANIFEST_ID = "reference_embers";

export type CacheHashKind = "semantic" | "content";
export type CachedModFiles = Map<string, Uint8Array>;
type CacheRecord = {
  bundle: PluginBundle;
  hashKind: CacheHashKind;
  semanticHash: string;
  contentHash?: string;
  /** Required for content records so the full pack hash can be recomputed. */
  files?: CachedModFiles;
  sizeBytes: number;
  lastAccessedAt: number;
  pinned: boolean;
  selected?: boolean;
  checkpoint?: boolean;
};

export type CacheEntryMetadata = {
  hash: string;
  sizeBytes: number;
  lastAccessedAt: number;
  pinned: boolean;
  selected?: boolean;
  checkpoint?: boolean;
};

export type CacheProtection = {
  selectedHash?: string | null;
  checkpointHashes?: readonly string[];
};

export type CacheEvictionDiagnostic = {
  reason: "within-budget" | "budget" | "protected-quota";
  message: string;
  budgetBytes: number;
  currentBytes: number;
  requestedBytes: number;
  protectedHashes: string[];
};

export type CacheEvictionPlan = {
  evict: string[];
  totalBytesAfter: number;
  diagnostic: CacheEvictionDiagnostic;
};

let cacheProtection: CacheProtection = {};

/** Set the active collection/checkpoint protection before cache writes or purge. */
export function setCacheProtection(protection: CacheProtection): void {
  cacheProtection = {
    selectedHash: tryNormalizeHash(protection.selectedHash) ?? null,
    checkpointHashes: (protection.checkpointHashes ?? [])
      .map((hash) => tryNormalizeHash(hash))
      .filter((hash): hash is string => hash !== null),
  };
}

function isProtected(entry: CacheEntryMetadata): boolean {
  return entry.pinned || entry.selected === true || entry.checkpoint === true ||
    entry.hash === cacheProtection.selectedHash ||
    cacheProtection.checkpointHashes?.includes(entry.hash) === true;
}

/** Pure LRU planner used by IndexedDB writes and local tests. */
export function planCacheEviction(
  entries: readonly CacheEntryMetadata[],
  incoming: { hash: string; sizeBytes: number },
  options: { budgetBytes?: number } = {},
): CacheEvictionPlan {
  const budgetBytes = options.budgetBytes ?? CACHE_BUDGET_BYTES;
  const normalizedIncoming = tryNormalizeHash(incoming.hash) ?? incoming.hash;
  const currentBytes = entries.reduce((sum, entry) => sum + Math.max(0, entry.sizeBytes), 0);
  const existing = entries.find((entry) => entry.hash === normalizedIncoming);
  let totalBytesAfter = currentBytes - (existing?.sizeBytes ?? 0) + Math.max(0, incoming.sizeBytes);
  const evict: string[] = [];
  const candidates = entries
    .filter((entry) => entry.hash !== normalizedIncoming && !isProtected(entry))
    .sort((left, right) => left.lastAccessedAt - right.lastAccessedAt || left.hash.localeCompare(right.hash));
  const protectedHashes = entries.filter(isProtected).map((entry) => entry.hash);
  while (totalBytesAfter > budgetBytes && candidates.length > 0) {
    const candidate = candidates.shift()!;
    evict.push(candidate.hash);
    totalBytesAfter -= candidate.sizeBytes;
  }
  const reason: CacheEvictionDiagnostic["reason"] = totalBytesAfter <= budgetBytes
    ? (evict.length > 0 ? "budget" : "within-budget")
    : "protected-quota";
  const message = reason === "protected-quota"
    ? `Cache quota exceeded: ${totalBytesAfter} bytes requested with ${budgetBytes} byte budget; pinned, selected or checkpoint entries were preserved (${protectedHashes.join(", ") || "none"}).`
    : reason === "budget"
      ? `Cache budget applied: evicted ${evict.length} least-recently-used unprotected entr${evict.length === 1 ? "y" : "ies"}.`
      : "Cache is within its aggregate budget.";
  return {
    evict,
    totalBytesAfter,
    diagnostic: { reason, message, budgetBytes, currentBytes, requestedBytes: Math.max(0, incoming.sizeBytes), protectedHashes },
  };
}

function cacheKey(hash: string): string {
  return `mod:${hash}`;
}

function invalidateLegacyContentRecords(req: IDBOpenDBRequest): void {
  const tx = req.transaction;
  if (!tx) return;
  const store = tx.objectStore(STORE);
  const cursorRequest = store.openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    const value = cursor.value as Partial<CacheRecord> | null;
      if (value?.hashKind === "content" && !isCachedModFiles(value.files)) {
      store.delete(cursor.primaryKey);
    }
    cursor.continue();
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error ?? new Error("indexedDB open failed"));
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE);
      }
      const oldVersion = event?.oldVersion ?? DB_VERSION;
      if (oldVersion < 2) invalidateLegacyContentRecords(req);
    };
  });
}

function tryNormalizeHash(hash: unknown): string | null {
  if (typeof hash !== "string") return null;
  try {
    return normalizeExpectedHash(hash) ?? null;
  } catch {
    return null;
  }
}

function withoutDeclaredHash(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { modHash: _modHash, ...bundle } = value as Record<string, unknown>;
  return bundle;
}

function isCachedModFiles(value: unknown): value is CachedModFiles {
  if (!(value instanceof Map)) return false;
  if (value.size > MAX_PACK_ENTRIES) return false;
  let totalBytes = 0;
  for (const [path, bytes] of value) {
    if (typeof path !== "string" || !isSafePackPath(path) || !(bytes instanceof Uint8Array)) return false;
    if (path.length > MAX_PACK_PATH_LENGTH) return false;
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_PACK_BYTES) return false;
    if (path.startsWith("assets/")) {
      if (validateAssetFile(path, bytes.byteLength)) return false;
    }
  }
  return true;
}

/** Validate an untrusted IndexedDB value and its key before restoring it. */
export async function validateCachedBundle(
  value: unknown,
  expectedHash: string,
  hashKind: CacheHashKind = "semantic",
  contentHash?: string,
  files?: CachedModFiles,
): Promise<PluginBundle | null> {
  const normalizedExpectedHash = tryNormalizeHash(expectedHash);
  if (!normalizedExpectedHash) return null;

  if (hashKind === "content") {
    if (!isCachedModFiles(files)) return null;
    const recomputedContentHash = await hashCanonicalPack(files);
    const normalizedContentHash = tryNormalizeHash(recomputedContentHash);
    if (!normalizedContentHash || normalizedContentHash !== normalizedExpectedHash) {
      return null;
    }
    const normalizedDeclaredContentHash = tryNormalizeHash(contentHash);
    if (!normalizedDeclaredContentHash || normalizedDeclaredContentHash !== normalizedContentHash) {
      return null;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const result = await validatePluginBundle(withoutDeclaredHash(value));
    if (!result.ok) return null;
    const loaded = await loadPackFromFiles(files);
    const loadedContentHash = (loaded as any).contentHash ?? (loaded as any).modHash;
    const loadedSemanticHash = (loaded as any).contentHash ? (loaded as any).modHash : result.modHash;
    if (!loaded.ok || loadedContentHash !== recomputedContentHash || loadedSemanticHash !== result.modHash) {
      return null;
    }
    const declaredHash = (value as { modHash?: unknown }).modHash;
    if (declaredHash !== undefined && (tryNormalizeHash(declaredHash) !== result.modHash)) {
      return null;
    }
    return result.value as PluginBundle;
  }
  const result = await validatePluginBundle(value, { expectedHash: normalizedExpectedHash });
  return result.ok ? (result.value as PluginBundle) : null;
}

export interface ValidatedContentRecord {
  bundle: PluginBundle;
  semanticHash: string;
  contentHash: string;
  files: CachedModFiles;
}

export interface CacheRecordInput {
  bundle: PluginBundle;
  files: CachedModFiles;
  contentHash?: string;
  semanticHash?: string;
}

export function cloneFiles(files: CachedModFiles): CachedModFiles {
  const cloned = new Map<string, Uint8Array>();
  for (const [path, bytes] of files) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    cloned.set(path, copy);
  }
  return cloned;
}

export function cloneBundle(bundle: PluginBundle): PluginBundle {
  return JSON.parse(JSON.stringify(bundle)) as PluginBundle;
}

export async function validateContentRecord(
  value: unknown,
): Promise<ValidatedContentRecord | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Partial<CacheRecord>;
  if (!isCachedModFiles(record.files) || !record.contentHash) return null;

  const validatedBundle = await validateCachedBundle(
    record.bundle,
    record.contentHash,
    "content",
    record.contentHash,
    record.files,
  );
  if (!validatedBundle) return null;

  const semantic = await validatePluginBundle(withoutDeclaredHash(validatedBundle));
  const recordSemanticHash = tryNormalizeHash(record.semanticHash);
  if (!semantic.ok || !recordSemanticHash || semantic.modHash !== recordSemanticHash) {
    return null;
  }

  const normalizedContentHash = tryNormalizeHash(record.contentHash);
  if (!normalizedContentHash) return null;

  return {
    bundle: cloneBundle(validatedBundle),
    semanticHash: semantic.modHash,
    contentHash: normalizedContentHash,
    files: cloneFiles(record.files),
  };
}

/**
 * Retrieve a fully validated content-backed cache record by contentHash or semantic modHash.
 * Returns bundle, semanticHash, contentHash, and cloned files.
 * Never returns corrupt or ambiguous records.
 */
export async function getCachedContentRecord(
  hash: string,
): Promise<ValidatedContentRecord | null> {
  const normalizedHash = tryNormalizeHash(hash);
  if (!normalizedHash) return null;

  const candidates: Partial<CacheRecord>[] = [];

  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const store = tx.objectStore(STORE);
      const req = store.openCursor();

      req.onerror = () => reject(req.error ?? new Error("cache cursor failed"));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }

        const value = cursor.value as Partial<CacheRecord> | null;
        const keyHash = typeof cursor.key === "string" ? tryNormalizeHash(cursor.key.replace(/^mod:/i, "")) : null;
        const recordContentHash = tryNormalizeHash(value?.contentHash);
        const recordSemanticHash = tryNormalizeHash(value?.semanticHash);
        const recordBundleHash = tryNormalizeHash((value?.bundle as { modHash?: unknown } | undefined)?.modHash);

        const matches =
          recordContentHash === normalizedHash ||
          recordSemanticHash === normalizedHash ||
          recordBundleHash === normalizedHash ||
          keyHash === normalizedHash;

        if (matches) {
          const isContentRecord = Boolean(value?.files || value?.hashKind === "content");
          if (isContentRecord && value) {
            candidates.push(value);
          }
        }

        cursor.continue();
      };
    });
  } finally {
    db.close();
  }

  if (candidates.length === 0) {
    return null;
  }

  const matchingValidRecords: ValidatedContentRecord[] = [];
  for (const candidate of candidates) {
    try {
      const validated = await validateContentRecord(candidate);
      if (validated) {
        matchingValidRecords.push(validated);
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }

  if (matchingValidRecords.length === 0) {
    return null;
  }

  const distinctContentHashes = new Set(
    matchingValidRecords.map((r) => r.contentHash),
  );
  if (distinctContentHashes.size > 1) {
    // Ambiguous: multiple distinct content-backed records match semantic modHash
    return null;
  }

  const bestRecord = matchingValidRecords[0]!;
  try {
    await touchCachedMod(cacheKey(bestRecord.contentHash), {
      bundle: bestRecord.bundle,
      hashKind: "content",
      semanticHash: bestRecord.semanticHash,
      contentHash: bestRecord.contentHash,
      files: bestRecord.files,
      sizeBytes: estimateRecordBytes(bestRecord.bundle, bestRecord.files),
      lastAccessedAt: 0,
    });
  } catch {
    // Non-critical if touch fails
  }

  return bestRecord;
}

export const retrieveCachedContentRecord = getCachedContentRecord;
export const getCachedRecord = getCachedContentRecord;

export async function putCachedContentRecord(
  recordOrHash: string | CacheRecordInput,
  maybeBundle?: PluginBundle,
  maybeFiles?: CachedModFiles,
): Promise<void> {
  let bundle: PluginBundle;
  let files: CachedModFiles;
  let contentHash: string | undefined;

  if (typeof recordOrHash === "string") {
    if (!maybeBundle || !maybeFiles) {
      throw new Error("putCachedContentRecord requires bundle and files");
    }
    bundle = maybeBundle;
    files = maybeFiles;
    contentHash = recordOrHash;
  } else {
    bundle = recordOrHash.bundle;
    files = recordOrHash.files;
    contentHash = recordOrHash.contentHash;
  }

  if (!files || !(files instanceof Map)) {
    throw new Error("CacheRejected: content records require pack files");
  }

  const recomputedHash = await hashCanonicalPack(files);
  const normalizedContentHash = tryNormalizeHash(contentHash ?? recomputedHash);
  if (!normalizedContentHash) {
    throw new Error("InvalidHash: expected 64-character SHA-256 hex string");
  }

  return putCachedMod(normalizedContentHash, bundle, "content", files);
}

export async function getCachedMod(
  hash: string,
): Promise<PluginBundle | null> {
  const normalizedHash = tryNormalizeHash(hash);
  if (!normalizedHash) return null;
  const key = cacheKey(normalizedHash);
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const store = tx.objectStore(STORE);
      const req = store.get(key);
      req.onerror = () => reject(req.error ?? new Error("cache get failed"));
      req.onsuccess = () => {
        const val = req.result;
        const record = val as Partial<CacheRecord> | null;
        if (record && record.bundle && (record.hashKind === "semantic" || record.hashKind === "content")) {
          void validateCachedBundle(record.bundle, normalizedHash, record.hashKind, record.contentHash, record.files)
            .then(async (bundle) => {
              if (!bundle) return null;
              const semantic = await validatePluginBundle(withoutDeclaredHash(bundle));
              const recordSemanticHash = tryNormalizeHash(record.semanticHash);
              if (!semantic.ok || !recordSemanticHash || semantic.modHash !== recordSemanticHash) return null;
              await touchCachedMod(key, record);
              return bundle;
            })
            .then(resolve)
            .catch(() => resolve(null));
          return;
        }
        // Legacy cache entries stored the raw bundle directly; keep accepting them
        // through semantic validation while newer content records require files.
        void validateCachedBundle(val, normalizedHash)
          .then(async (bundle) => {
            if (bundle) await touchCachedMod(key, { bundle, hashKind: "semantic", semanticHash: normalizedHash, pinned: bundle.manifest.id === DEFAULT_PINNED_MANIFEST_ID, sizeBytes: estimateRecordBytes(bundle), lastAccessedAt: 0 });
            return bundle;
          })
          .then(resolve)
          .catch(() => resolve(null));
      };
    });
  } finally {
    db.close();
  }
}

export async function putCachedMod(
  hash: string,
  bundle: PluginBundle,
  hashKind: CacheHashKind = "semantic",
  files?: CachedModFiles,
  options: { pinned?: boolean; selected?: boolean; checkpoint?: boolean } = {},
): Promise<void> {
  const normalizedHash = tryNormalizeHash(hash);
  if (!normalizedHash) {
    throw new Error("InvalidHash: expected hash must be a 64-character SHA-256 hex string");
  }
  let contentHash: string | undefined;
  if (hashKind === "content") {
    if (!isCachedModFiles(files)) {
      throw new Error(`CacheRejected: content records require pack files ${normalizedHash}`);
    }
    contentHash = await hashCanonicalPack(files);
  }
  const validated = await validateCachedBundle(bundle, normalizedHash, hashKind, contentHash, files);
  if (!validated) {
    throw new Error(`CacheRejected: bundle does not match hash ${normalizedHash}`);
  }
  const semantic = await validatePluginBundle(withoutDeclaredHash(validated));
  if (!semantic.ok) {
    throw new Error(`CacheRejected: invalid bundle ${normalizedHash}`);
  }
  const record: CacheRecord = withMetadata({
    bundle: validated,
    hashKind,
    semanticHash: semantic.modHash,
    ...(hashKind === "content" ? { contentHash } : {}),
    ...(hashKind === "content" ? { files } : {}),
  }, normalizedHash, options);
  const key = cacheKey(normalizedHash);
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      // Small test doubles and older embedded WebViews may not expose
      // enumeration APIs. Preserve cache correctness there; real IndexedDB
      // takes the aggregate-budget/LRU branch below.
      if (typeof store.getAll !== "function" || typeof store.getAllKeys !== "function") {
        const fallback = store.put(record, key);
        fallback.onerror = () => reject(fallback.error ?? new Error("cache put failed"));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("cache transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("cache transaction aborted"));
        return;
      }
      const all = store.getAll();
      const allKeys = store.getAllKeys();
      all.onerror = () => reject(all.error ?? new Error("cache list failed"));
      allKeys.onerror = () => reject(allKeys.error ?? new Error("cache key list failed"));
      // Both enumeration requests belong to the same transaction, but their
      // success events may arrive in either order. Installing the key handler
      // from inside the records handler can miss an already-fired event and
      // leave the transaction with no write, which surfaces as AbortError in
      // real IndexedDB implementations during fast route changes.
      let records: unknown[] | undefined;
      let keys: IDBValidKey[] | undefined;
      let planned = false;
      const planAndWrite = () => {
        if (planned || records === undefined || keys === undefined) return;
        planned = true;
        const entries: CacheEntryMetadata[] = [];
        for (let index = 0; index < records.length; index += 1) {
          const metadata = recordMetadata(keys[index], records[index]);
          if (metadata) entries.push(metadata);
        }
        const existing = entries.find((entry) => entry.hash === normalizedHash);
        const protectedRecord = existing && (existing.pinned || existing.selected || existing.checkpoint);
        if (protectedRecord) {
          record.pinned = existing.pinned;
          record.selected = existing.selected;
          record.checkpoint = existing.checkpoint;
        }
        const plan = planCacheEviction(entries, { hash: normalizedHash, sizeBytes: record.sizeBytes });
        if (plan.diagnostic.reason === "protected-quota") {
          const error = new Error(`CacheQuotaExceeded: ${plan.diagnostic.message}`);
          error.name = "CacheQuotaExceeded";
          try { tx.abort(); } catch { /* already finished */ }
          reject(error);
          return;
        }
        for (const evictionHash of plan.evict) store.delete(cacheKey(evictionHash));
        const req = store.put(record, key);
        req.onerror = () => reject(req.error ?? new Error("cache put failed"));
      };
      all.onsuccess = () => {
        records = (all.result ?? []) as unknown[];
        planAndWrite();
      };
      allKeys.onsuccess = () => {
        keys = (allKeys.result ?? []) as IDBValidKey[];
        planAndWrite();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("cache transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("cache transaction aborted"));
    });
  } finally {
    db.close();
  }
}

async function touchCachedMod(key: string, record: Partial<CacheRecord>): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).get(key);
      req.onerror = () => reject(req.error ?? new Error("cache touch failed"));
      req.onsuccess = () => {
        if (!req.result) return;
        const current = req.result as CacheRecord;
        const put = tx.objectStore(STORE).put({ ...current, lastAccessedAt: Date.now() }, key);
        put.onerror = () => reject(put.error ?? new Error("cache touch failed"));
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("cache touch transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("cache touch transaction aborted"));
    });
  } finally {
    db.close();
  }
}

export type CacheDiagnostics = {
  budgetBytes: number;
  usedBytes: number;
  entries: CacheEntryMetadata[];
  availableBytes: number;
};

export async function getCacheDiagnostics(): Promise<CacheDiagnostics> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const store = tx.objectStore(STORE);
      const req = store.getAll();
      const keys = store.getAllKeys();
      req.onerror = () => reject(req.error ?? new Error("cache diagnostics failed"));
      keys.onerror = () => reject(keys.error ?? new Error("cache diagnostics keys failed"));
      req.onsuccess = () => {
        keys.onsuccess = () => {
        const entries: CacheEntryMetadata[] = [];
        const values = req.result as unknown[];
        for (let index = 0; index < values.length; index += 1) {
          const metadata = recordMetadata((keys.result as IDBValidKey[])[index], values[index]);
          if (metadata) entries.push(metadata);
        }
        const usedBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
        resolve({ budgetBytes: CACHE_BUDGET_BYTES, usedBytes, entries, availableBytes: Math.max(0, CACHE_BUDGET_BYTES - usedBytes) });
        };
      };
    });
  } finally {
    db.close();
  }
}

/** Purge only unprotected entries unless the caller explicitly acknowledges the warning. */
export async function purgeCachedMods(options: { acknowledgeProtected?: boolean; includePinned?: boolean } = {}): Promise<CacheEvictionDiagnostic> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const req = store.getAll();
      const allKeys = store.getAllKeys();
      req.onerror = () => reject(req.error ?? new Error("cache purge list failed"));
      allKeys.onerror = () => reject(allKeys.error ?? new Error("cache purge keys failed"));
      req.onsuccess = () => {
        allKeys.onsuccess = () => {
        const entries: CacheEntryMetadata[] = [];
        const keys: string[] = [];
        const values = req.result as unknown[];
        for (let index = 0; index < values.length; index += 1) {
          const key = (allKeys.result as IDBValidKey[])[index];
          const metadata = recordMetadata(key, values[index]);
          if (metadata && typeof key === "string") { entries.push(metadata); keys.push(key); }
        }
        const protectedEntries = entries.filter(isProtected);
        if (options.includePinned && protectedEntries.length > 0 && options.acknowledgeProtected !== true) {
          const diagnostic: CacheEvictionDiagnostic = { reason: "protected-quota", message: `Purge blocked: confirmation is required before removing protected cache entries (${protectedEntries.map((entry) => entry.hash).join(", ")}).`, budgetBytes: CACHE_BUDGET_BYTES, currentBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0), requestedBytes: 0, protectedHashes: protectedEntries.map((entry) => entry.hash) };
          try { tx.abort(); } catch { /* already finished */ }
          reject(new Error(diagnostic.message));
          return;
        }
        for (let index = 0; index < entries.length; index += 1) {
          if (!isProtected(entries[index]!) || options.includePinned === true) store.delete(keys[index]!);
        }
        const diagnostic: CacheEvictionDiagnostic = { reason: "budget", message: `Purged ${entries.length - protectedEntries.length} unprotected cache entries.`, budgetBytes: CACHE_BUDGET_BYTES, currentBytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0), requestedBytes: 0, protectedHashes: protectedEntries.map((entry) => entry.hash) };
        tx.oncomplete = () => resolve(diagnostic);
        };
      };
      tx.onerror = () => reject(tx.error ?? new Error("cache purge transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("cache purge transaction aborted"));
    });
  } finally {
    db.close();
  }
}

function estimateRecordBytes(bundle: PluginBundle, files?: CachedModFiles): number {
  const bundleBytes = new TextEncoder().encode(JSON.stringify(bundle)).byteLength;
  const fileBytes = files ? [...files.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0) : 0;
  return bundleBytes + fileBytes;
}

function recordMetadata(key: unknown, value: unknown): CacheEntryMetadata | null {
  if (typeof key !== "string" || !key.startsWith("mod:")) return null;
  const hash = key.slice(4);
  if (!tryNormalizeHash(hash)) return null;
  const record = value as Partial<CacheRecord> | null;
  if (!record || !record.bundle) return null;
  return {
    hash,
    sizeBytes: Number.isFinite(record.sizeBytes) ? Math.max(0, Number(record.sizeBytes)) : estimateRecordBytes(record.bundle, record.files),
    lastAccessedAt: Number.isFinite(record.lastAccessedAt) ? Number(record.lastAccessedAt) : 0,
    pinned: record.pinned === true,
    selected: record.selected === true,
    checkpoint: record.checkpoint === true,
  };
}

function withMetadata(record: Omit<CacheRecord, "sizeBytes" | "lastAccessedAt" | "pinned">, hash: string, options: { pinned?: boolean; selected?: boolean; checkpoint?: boolean } = {}): CacheRecord {
  return {
    ...record,
    sizeBytes: estimateRecordBytes(record.bundle, record.files),
    lastAccessedAt: Date.now(),
    pinned: options.pinned ?? record.bundle.manifest.id === DEFAULT_PINNED_MANIFEST_ID,
    ...(options.selected === undefined ? {} : { selected: options.selected }),
    ...(options.checkpoint === undefined ? {} : { checkpoint: options.checkpoint }),
    // Keep the hash in the object only through the IndexedDB key; this avoids duplicate identity fields.
    semanticHash: record.semanticHash || hash,
  };
}

/** Remove one staged cache entry during an install rollback. */
export async function removeCachedMod(hash: string): Promise<void> {
  const normalizedHash = tryNormalizeHash(hash);
  if (!normalizedHash) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).delete(cacheKey(normalizedHash));
      req.onerror = () => reject(req.error ?? new Error("cache delete failed"));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("cache delete transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("cache delete transaction aborted"));
    });
  } finally {
    db.close();
  }
}
