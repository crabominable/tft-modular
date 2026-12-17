import { unzipSync } from "fflate";
import {
  MAX_PACK_ENTRIES,
  MAX_PACK_BYTES,
  MAX_PACK_PATH_LENGTH,
  validateAssetFile,
} from "./limits.ts";

/**
 * Reject path traversal, absolute paths, drive letters, backslashes, empty segments.
 */
export function isSafePackPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.length > MAX_PACK_PATH_LENGTH) return false;
  if (path.includes("\\")) return false;
  if (path.startsWith("/")) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;
  if (path.includes("\0")) return false;

  const segments = path.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

export type UnzipResult =
  | { ok: true; files: Map<string, Uint8Array>; totalBytes: number }
  | { ok: false; error: string };

function normalizeZipPath(rawPath: string): string {
  let path = rawPath.replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

/**
 * Filesystems such as Windows are case-insensitive and Unicode-normalizing;
 * use the same collision key for archive and directory ingestion while
 * retaining the original safe spelling in the returned file map.
 */
export function canonicalPackPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * Decompress zip bytes into a path → bytes map with safety checks.
 */
export function unzipPackBytes(bytes: Uint8Array): UnzipResult {
  if (bytes.byteLength > MAX_PACK_BYTES) {
    return {
      ok: false,
      error: `PackTooLarge: compressed size ${bytes.byteLength} > MAX_PACK_BYTES`,
    };
  }

  let raw: Record<string, Uint8Array>;
  let preflightError: string | null = null;
  let declaredTotalBytes = 0;
  const seenPaths = new Set<string>();
  // Directory entries never land in the file map, but their normalized paths
  // are tracked so a file/dir collision (extraction-confusion) is rejected
  // during preflight instead of silently resolving to one side.
  const seenDirPaths = new Set<string>();
  try {
    raw = unzipSync(bytes, {
      filter: (file) => {
        if (preflightError) return false;
        const isDirectory = file.name.endsWith("/");
        const path = normalizeZipPath(file.name).replace(/\/+$/, "");
        const pathKey = canonicalPackPath(path);
        if (isDirectory) {
          if (path && !isSafePackPath(path)) {
            preflightError = `UnsafePackPath: ${file.name}`;
          } else if (path && (seenPaths.has(pathKey) || seenDirPaths.has(pathKey))) {
            preflightError = `DuplicatePath: ${path}`;
          } else if (path) {
            seenDirPaths.add(pathKey);
          }
          return false;
        }
        if (!isSafePackPath(path)) {
          preflightError = `UnsafePackPath: ${file.name}`;
          return false;
        }
        if (seenPaths.has(pathKey) || seenDirPaths.has(pathKey)) {
          preflightError = `DuplicatePath: ${path}`;
          return false;
        }
        seenPaths.add(pathKey);
        if (seenPaths.size > MAX_PACK_ENTRIES) {
          preflightError = `Too many pack entries: ${seenPaths.size} > MAX_PACK_ENTRIES (${MAX_PACK_ENTRIES})`;
          return false;
        }
        if (typeof file.originalSize !== "number" ||
            !Number.isSafeInteger(file.originalSize) || file.originalSize < 0) {
          preflightError = `InvalidZip: invalid uncompressed size for ${file.name}`;
          return false;
        }
        if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0) {
          preflightError = `InvalidZip: invalid compressed size for ${file.name}`;
          return false;
        }
        const assetValidationError = validateAssetFile(path, file.originalSize);
        if (assetValidationError) {
          preflightError = assetValidationError;
          return false;
        }
        // Single-entry cap before allocation: one declared-huge entry must
        // fail on its own, even when it is the only entry in the archive.
        // Declared sizes are untrusted, so the post-decompression total below
        // re-enforces the same bound on bytes actually produced.
        if (file.originalSize > MAX_PACK_BYTES) {
          preflightError = `PackTooLarge: entry ${file.name} uncompressed ${file.originalSize} > MAX_PACK_BYTES (${MAX_PACK_BYTES})`;
          return false;
        }
        if (typeof file.originalSize === "number") {
          declaredTotalBytes += file.originalSize;
          if (declaredTotalBytes > MAX_PACK_BYTES) {
            preflightError = `PackTooLarge: uncompressed ${declaredTotalBytes} > MAX_PACK_BYTES`;
            return false;
          }
        }
        return true;
      },
    });
  } catch (err) {
    return {
      ok: false,
      error: `InvalidZip: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (preflightError) return { ok: false, error: preflightError };

  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;

  for (const [rawPath, data] of Object.entries(raw)) {
    if (rawPath.endsWith("/")) continue;

    const path = normalizeZipPath(rawPath);

    if (!isSafePackPath(path)) {
      return { ok: false, error: `UnsafePackPath: ${rawPath}` };
    }

    totalBytes += data.byteLength;
    if (totalBytes > MAX_PACK_BYTES) {
      return {
        ok: false,
        error: `PackTooLarge: uncompressed ${totalBytes} > MAX_PACK_BYTES`,
      };
    }

    if (files.has(path) || seenDirPaths.has(canonicalPackPath(path))) {
      return { ok: false, error: `DuplicatePath: ${path}` };
    }
    const assetValidationError = validateAssetFile(path, data.byteLength);
    if (assetValidationError) {
      return { ok: false, error: assetValidationError };
    }
    files.set(path, data);
  }

  return { ok: true, files, totalBytes };
}
