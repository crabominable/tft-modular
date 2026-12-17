/**
 * Browser pack load: zip file, URL fetch, default JSON, local hash cache.
 * Network is only used for explicit URL load; cache never rehosts.
 */

import {
  loadPackFromFiles,
  loadPackFromZip,
  MAX_PACK_BYTES,
  normalizeExpectedHash,
  validatePluginBundle,
  type PluginPack,
} from "@tft/plugin-loader/browser";
import { getCachedMod, putCachedMod, removeCachedMod } from "./modCache.ts";
import type { PluginBundle } from "./types.ts";
import { isHash64Hex, type CanonicalCollection, type CollectionRecord } from "./app/persistence.ts";
import { rememberSessionCollectionMetadata, sessionCollectionMetadata } from "./app/collection-runtime.ts";

export type CollectionCache = {
  get(hash: string): Promise<PluginBundle | null>;
  put(hash: string, bundle: PluginBundle): Promise<void>;
  remove(hash: string): Promise<void>;
};

export type CollectionInstallStore = {
  installCollection(record: CollectionRecord): boolean;
};

const indexedDbCollectionCache: CollectionCache = {
  get: getCachedMod,
  put: (hash, bundle) => putCachedMod(hash, bundle),
  remove: removeCachedMod,
};

/**
 * Build an installed-collection record from an already validated bundle.
 * The bundle must carry a modHash produced by the safe loaders below;
 * hand-built packs without one are rejected instead of bypassing validation.
 */
export function bundleToCollectionRecord(
  bundle: PluginBundle,
  source: CollectionRecord["source"],
  installedAt: string = new Date().toISOString(),
): CanonicalCollection {
  const modHash = typeof bundle.modHash === "string" ? bundle.modHash : "";
  const name = bundle.manifest?.name ?? "";
  const version = bundle.manifest?.version ?? "";
  if (modHash.length === 0 || name.length === 0 || version.length === 0) {
    throw new Error("InvalidPack: o pack precisa de manifest com nome, versão e hash validado");
  }
  return {
    modHash,
    name,
    version,
    source,
    unitCount: bundle.units.length,
    traitCount: bundle.traits.length,
    favorite: false,
    installedAt,
    legacyId: bundle.manifest.id,
  };
}

/**
 * Atomically install an already validated bundle across the cache and the
 * canonical store. The cache is staged first; if either stage or persistence
 * fails, a newly staged entry is removed and no ready collection is committed.
 */
export async function installValidatedCollection(
  bundle: PluginBundle,
  source: CollectionRecord["source"],
  store: CollectionInstallStore,
  cache: CollectionCache = indexedDbCollectionCache,
): Promise<CollectionRecord> {
  const normalizedHash = normalizeExpectedHash(bundle.modHash);
  if (!normalizedHash || !isHash64Hex(normalizedHash)) {
    throw new Error("InvalidPack: o bundle precisa de um hash SHA-256 validado");
  }
  const normalizedBundle = bundle.modHash === normalizedHash ? bundle : { ...bundle, modHash: normalizedHash };
  const record = bundleToCollectionRecord(normalizedBundle, source);
  let existed = false;
  let staged = false;
  try {
    existed = (await cache.get(normalizedHash)) !== null;
    if (!existed) {
      // Mark before put: an implementation may write and then reject, leaving
      // a partial entry that still needs to be rolled back.
      staged = true;
      await cache.put(normalizedHash, normalizedBundle);
    }
    if (!store.installCollection(record)) {
      throw new Error("CollectionPersistFailed: a colecao nao foi persistida");
    }
    const existingMetadata = sessionCollectionMetadata(normalizedHash);
    rememberSessionCollectionMetadata(normalizedHash, existingMetadata ?? {
      source,
      distribution: { policy: "local-only", declared: false },
    });
    return record;
  } catch (error) {
    if (staged) {
      try {
        await cache.remove(normalizedHash);
      } catch (rollbackError) {
        const reason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(`${error instanceof Error ? error.message : String(error)}; rollback failed: ${reason}`);
      }
    }
    throw error;
  }
}

export function packToBundle(pack: PluginPack, modHash: string): PluginBundle {
  return {
    manifest: pack.manifest,
    units: pack.units as PluginBundle["units"],
    traits: pack.traits as PluginBundle["traits"],
    abilities: pack.abilities,
    modHash,
  };
}

export type ValidatedPackFilesRecord = {
  bundle: PluginBundle;
  contentHash: string;
  semanticHash: string;
  files: Map<string, Uint8Array>;
};

/**
 * Validate a room's complete file envelope before installing its bundle or
 * opening the multiplayer socket. Both the file/content identity and the
 * semantic gameplay identity must match the room advertisement exactly.
 */
export async function loadBundleFromPackFiles(
  input: Map<string, Uint8Array> | Record<string, Uint8Array>,
  expectedContentHash: string,
  expectedSemanticHash: string,
): Promise<ValidatedPackFilesRecord> {
  const contentHash = normalizeExpectedHash(expectedContentHash);
  const semanticHash = normalizeExpectedHash(expectedSemanticHash);
  if (!contentHash || !isHash64Hex(contentHash) || !semanticHash || !isHash64Hex(semanticHash)) {
    throw new Error("InvalidPackHashes: sala sem hashes SHA-256 válidos para conteúdo e gameplay");
  }

  const files = input instanceof Map ? new Map(input) : new Map(Object.entries(input));
  const result = await loadPackFromFiles(files);
  if (!result.ok) throw new Error(result.error);
  if (!result.contentHash || !isHash64Hex(result.contentHash)) {
    throw new Error("MissingPackContentHash: o envelope não contém identidade de arquivos validada");
  }
  if (result.contentHash.toLowerCase() !== contentHash) {
    throw new Error(`PackContentHashMismatch: esperado ${contentHash}, recebido ${result.contentHash}`);
  }
  if (result.modHash.toLowerCase() !== semanticHash) {
    throw new Error(`PackSemanticHashMismatch: esperado ${semanticHash}, recebido ${result.modHash}`);
  }

  const bundle = packToBundle(result.pack, semanticHash);
  const validatedFiles = new Map<string, Uint8Array>();
  for (const [path, bytes] of result.files) validatedFiles.set(path, bytes.slice());
  rememberSessionCollectionMetadata(semanticHash, {
    source: "server",
    distribution: result.distribution ?? { policy: "local-only", declared: false },
    contentHash,
  });
  return { bundle, contentHash, semanticHash, files: validatedFiles };
}

/** Cache an already validated room pack without making cache availability a join prerequisite. */
export async function cacheValidatedPackFiles(record: ValidatedPackFilesRecord): Promise<boolean> {
  const contentCached = await cacheBundleBestEffort(() =>
    putCachedMod(record.contentHash, record.bundle, "content", record.files),
  );
  if (record.semanticHash !== record.contentHash) {
    await cacheBundleBestEffort(() => putCachedMod(record.semanticHash, record.bundle, "semantic"));
  }
  return contentCached;
}

export const PACK_FETCH_TIMEOUT_MS = 15_000;
const MAX_PACK_URL_LENGTH = 2_048;

export async function cacheBundleBestEffort(
  write: () => Promise<void>,
  onError: (error: Error) => void = (error) => console.warn("[mod-cache] pack kept in memory; local cache write failed", error),
): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    onError(normalized);
    return false;
  }
}

/** Persist a validated bundle so created/imported collections can be reopened offline. */
export function cacheValidatedBundle(bundle: PluginBundle): Promise<boolean> {
  if (!bundle.modHash) return Promise.resolve(false);
  return cacheBundleBestEffort(() => putCachedMod(bundle.modHash!, bundle));
}

export function validatePackUrl(value: string, allowedOrigin?: string): string {
  if (value.length === 0 || value.length > MAX_PACK_URL_LENGTH) {
    throw new Error(`InvalidPackUrl: URL must contain 1-${MAX_PACK_URL_LENGTH} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("InvalidPackUrl: informe uma URL completa");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("InvalidPackUrl: apenas URLs http(s) são aceitas");
  }
  if (parsed.username || parsed.password) {
    throw new Error("InvalidPackUrl: URLs com credenciais não são aceitas");
  }
  if (allowedOrigin) {
    let origin: URL;
    try {
      origin = new URL(allowedOrigin);
    } catch {
      throw new Error("InvalidPackUrl: origem atual inválida");
    }
    if (parsed.origin !== origin.origin) {
      throw new Error("InvalidPackUrl: somente URLs da origem atual são aceitas");
    }
  }
  return parsed.href;
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = PACK_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const upstreamSignal = init?.signal;
  const abortFromCaller = () => controller.abort(upstreamSignal?.reason);
  upstreamSignal?.addEventListener("abort", abortFromCaller, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw new Error(`PackFetchTimeout: request exceeded ${timeoutMs}ms`);
    throw error;
  } finally {
    clearTimeout(timeout);
    upstreamSignal?.removeEventListener("abort", abortFromCaller);
  }
}

async function readResponseBytes(res: Response): Promise<Uint8Array> {
  const contentLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_PACK_BYTES) {
    const error = new Error(`PackTooLarge: ${contentLength} > MAX_PACK_BYTES`);
    try {
      await res.body?.cancel(error);
    } catch {
      // Cancellation is best-effort; preserve the size-limit error.
    }
    throw error;
  }
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        try {
          reader.releaseLock();
        } catch {
          // A cancelled reader may already have released its lock.
        }
      }
    };
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > MAX_PACK_BYTES) {
          throw new Error(`PackTooLarge: ${total} > MAX_PACK_BYTES`);
        }
        chunks.push(part.value);
      }
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // Cancellation is best-effort; preserve the original read error.
      }
      throw error;
    } finally {
      release();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_PACK_BYTES) throw new Error(`PackTooLarge: ${bytes.byteLength} > MAX_PACK_BYTES`);
  return bytes;
}

async function cancelResponseBodyBestEffort(res: Response, error: Error): Promise<void> {
  try {
    await res.body?.cancel(error);
  } catch {
    // Cancellation is best-effort; preserve the original HTTP error.
  }
}

async function validateBundleOrThrow(
  value: unknown,
  expectedHash?: string,
): Promise<PluginBundle> {
  const result = await validatePluginBundle(value, { expectedHash });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.value as PluginBundle;
}

/**
 * Validate a JSON bundle received from a trusted transport boundary.
 * The server-provided hash is still treated as untrusted input: the loader
 * recomputes the canonical hash before the bundle can enter the cache/store.
 */
export async function validateBundle(value: unknown, expectedHash?: string): Promise<PluginBundle> {
  return validateBundleOrThrow(value, expectedHash);
}

export async function loadBundleFromZipBytes(
  bytes: Uint8Array,
  expectedHash?: string,
): Promise<PluginBundle> {
  const expected = normalizeExpectedHash(expectedHash);
  if (bytes.byteLength > MAX_PACK_BYTES) {
    throw new Error(`PackTooLarge: ${bytes.byteLength} > MAX_PACK_BYTES`);
  }
  const result = await loadPackFromZip(bytes);
  if (!result.ok) {
    throw new Error(result.error);
  }
  if (typeof result.contentHash !== "string") {
    throw new Error("InvalidPack: file packs must provide a full content hash");
  }
  if (expected) {
    if (expected !== result.contentHash && expected !== result.modHash) {
      throw new Error(`HashMismatch: expected ${expectedHash}, got ${result.contentHash}`);
    }
  }
  const bundle = packToBundle(result.pack, result.modHash);
  rememberSessionCollectionMetadata(result.modHash, {
    source: "file",
    distribution: result.distribution ?? { policy: "local-only", declared: false },
    ...(result.contentHash ? { contentHash: result.contentHash } : {}),
  });
  await cacheBundleBestEffort(() => putCachedMod(result.contentHash!, bundle, "content", result.files));
  if (result.modHash !== result.contentHash) await cacheBundleBestEffort(() => putCachedMod(result.modHash!, bundle, "semantic"));
  return bundle;
}

export async function loadBundleFromFile(file: File): Promise<PluginBundle> {
  if (file.size > MAX_PACK_BYTES) {
    throw new Error(`PackTooLarge: file ${file.size} > MAX_PACK_BYTES`);
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  return loadBundleFromZipBytes(buf);
}

/**
 * Fetch a zip pack from URL. If `expectedHash` is set and present in
 * IndexedDB, skip network and return the cached bundle.
 */
export async function loadBundleFromUrl(
  url: string,
  expectedHash?: string,
): Promise<{ bundle: PluginBundle; fromCache: boolean }> {
  const allowedOrigin = typeof window !== "undefined" ? window.location.origin : undefined;
  const safeUrl = validatePackUrl(url, allowedOrigin);
  const hash = normalizeExpectedHash(expectedHash);
  if (hash) {
    const hit = await getCachedMod(hash);
    if (hit) {
      return { bundle: hit, fromCache: true };
    }
  }

  let res: Response;
  try {
    res = await fetchWithTimeout(safeUrl);
  } catch (err) {
    throw new Error(
      `PackFetchFailed: ${safeUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    const error = new Error(`PackFetchFailed: ${safeUrl} (${res.status} ${res.statusText})`);
    await cancelResponseBodyBestEffort(res, error);
    throw error;
  }
  const buf = await readResponseBytes(res);

  const contentType = res.headers.get("content-type") ?? "";
  // Accept zip or opaque binary; JSON packs can still fall through zip fail.
  const looksJson =
    contentType.includes("application/json") ||
    safeUrl.toLowerCase().split("?")[0]!.endsWith(".json");

  if (looksJson) {
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
    } catch (err) {
      throw new Error(
        `InvalidBundleJson: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const bundle = await validateBundleOrThrow(raw, hash);
    rememberSessionCollectionMetadata(bundle.modHash!, {
      source: "url",
      distribution: { policy: "local-only", declared: false },
    });
    // JSON has no pack file map, so it is cached under its semantic modHash.
    await cacheBundleBestEffort(() => putCachedMod(bundle.modHash!, bundle));
    return { bundle, fromCache: false };
  }

  const bundle = await loadBundleFromZipBytes(buf, hash);
  return { bundle, fromCache: false };
}

export async function loadBundleFromCache(
  hash: string,
): Promise<PluginBundle> {
  const normalizedHash = normalizeExpectedHash(hash);
  if (!normalizedHash) {
    throw new Error("InvalidHash: expected hash must be a 64-character SHA-256 hex string");
  }
  const hit = await getCachedMod(normalizedHash);
  if (!hit) {
    throw new Error(`CacheMiss: mod:${normalizedHash}`);
  }
  return hit;
}

/** Built-in offline slice: bundled reference-mod JSON. */
export async function loadDefaultReference(): Promise<PluginBundle> {
  const res = await fetch("/reference-mod.json");
  if (!res.ok) {
    const error = new Error(
      `Failed to fetch /reference-mod.json (${res.status}). Run: node --experimental-strip-types tools/bundle-mod.mjs`,
    );
    await cancelResponseBodyBestEffort(res, error);
    throw error;
  }
  const buf = await readResponseBytes(res);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
  } catch (err) {
    throw new Error(
      `InvalidBundleJson: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const bundle = await validateBundleOrThrow(raw);
  rememberSessionCollectionMetadata(bundle.modHash!, {
    source: "builtin",
    distribution: { policy: "official", declared: true },
  });
  await cacheBundleBestEffort(() => putCachedMod(bundle.modHash!, bundle));
  return bundle;
}
