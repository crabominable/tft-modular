import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { canonicalPackPath, isSafePackPath } from "./zip.ts";
import {
  MAX_ASSET_BYTES,
  MAX_PACK_BYTES,
  MAX_PACK_ENTRIES,
  validateAssetFile,
} from "./limits.ts";
import { loadPackFromFiles, type LoadResult } from "./load-core.ts";

type WalkState = {
  entries: number;
  totalBytes: number;
  pathKeys: Set<string>;
};

/** Cap recursion depth: legit packs nest a few levels; deep nesting risks stack exhaustion. */
const MAX_WALK_DEPTH = 64;
const READ_CHUNK_BYTES = 64 * 1024;

type StableReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: string };

function sameFileStat(left: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }, right: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

async function readStableFile(
  abs: string,
  rel: string,
  realRoot: string,
  initialStat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
  maxBytes: number,
): Promise<StableReadResult> {
  let realFile: string;
  try {
    realFile = await realpath(abs);
  } catch (err) {
    return { ok: false, error: `FileReadFailed: ${rel}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isWithinRoot(realRoot, realFile)) {
    return { ok: false, error: `PathEscapesRoot: ${rel}` };
  }

  // O_NOFOLLOW is available on Unix-like systems. Windows has no equivalent
  // flag in Node; the realpath + handle stat checks still close the usual
  // path replacement window without following a link on supported systems.
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(abs, constants.O_RDONLY | noFollow);
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || !sameFileStat(initialStat, openedStat)) {
      return { ok: false, error: `FileChanged: ${rel} changed before reading` };
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const readLength = Math.min(READ_CHUNK_BYTES, maxBytes - total + 1);
      const chunk = new Uint8Array(readLength);
      const result = await handle.read(chunk, 0, readLength, null);
      if (result.bytesRead === 0) break;
      chunks.push(new Uint8Array(chunk.subarray(0, result.bytesRead)));
      total += result.bytesRead;
      if (total > maxBytes) {
        return { ok: false, error: `FileTooLarge: ${rel} exceeds bounded read (${maxBytes} bytes)` };
      }
    }

    const finalStat = await handle.stat();
    if (!sameFileStat(initialStat, finalStat)) {
      return { ok: false, error: `FileChanged: ${rel} changed during reading` };
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes };
  } catch (err) {
    return { ok: false, error: `FileReadFailed: ${rel}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
  return candidate === realRoot || candidate.startsWith(realRoot + path.sep);
}

async function walkDirectory(
  root: string,
  realRoot: string,
  base: string,
  out: Map<string, Uint8Array>,
  state: WalkState,
  seenDirs: Set<string>,
  depth: number,
): Promise<string | null> {
  if (depth > MAX_WALK_DEPTH) {
    return `PackTooDeep: directory nesting exceeds ${MAX_WALK_DEPTH} levels`;
  }
  const entries = await readdir(base, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(base, entry.name);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    // Never trust Dirent type alone: lstat without following links.
    let st;
    try {
      st = await lstat(abs);
    } catch (err) {
      return `DirectoryReadFailed: ${rel}: ${err instanceof Error ? err.message : String(err)}`;
    }
    // Reject symlinks (files AND dirs) before any follow: a link whose
    // target lives outside the pack would otherwise escape the root, and a
    // link cycle/junction loop would recurse forever. Covers reparse points.
    if (st.isSymbolicLink()) {
      return `UnsafeSymlink: ${rel}`;
    }
    if (st.isDirectory()) {
      let real: string;
      try {
        real = await realpath(abs);
      } catch (err) {
        return `DirectoryReadFailed: ${rel}: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (!isWithinRoot(realRoot, real)) {
        return `PathEscapesRoot: ${rel}`;
      }
      if (seenDirs.has(real)) {
        return `DirectoryCycle: ${rel}`;
      }
      seenDirs.add(real);
      const err = await walkDirectory(root, realRoot, abs, out, state, seenDirs, depth + 1);
      if (err) return err;
      continue;
    }
    // Only regular files are ingested: FIFOs, sockets, devices and other
    // non-regular nodes must never be opened or hashed as pack content.
    if (!st.isFile()) {
      return `UnsupportedFileType: ${rel}`;
    }

    if (!isSafePackPath(rel)) {
      return `UnsafePackPath: ${rel}`;
    }
    if (!Number.isSafeInteger(st.size) || st.size < 0) {
      return `InvalidFileSize: ${rel}`;
    }
    const assetError = validateAssetFile(rel, st.size);
    if (assetError) return assetError;
    state.entries += 1;
    if (state.entries > MAX_PACK_ENTRIES) {
      return `Too many pack entries: ${state.entries} > MAX_PACK_ENTRIES (${MAX_PACK_ENTRIES})`;
    }
    state.totalBytes += st.size;
    if (state.totalBytes > MAX_PACK_BYTES) {
      return `PackTooLarge: ${state.totalBytes} > MAX_PACK_BYTES (${MAX_PACK_BYTES})`;
    }
    const pathKey = canonicalPackPath(rel);
    if (state.pathKeys.has(pathKey)) {
      return `DuplicatePath: ${rel}`;
    }
    state.pathKeys.add(pathKey);
    const priorTotalBytes = state.totalBytes - st.size;
    const maxFileBytes = rel.startsWith("assets/") ? MAX_ASSET_BYTES : MAX_PACK_BYTES;
    const maxTotalBytes = MAX_PACK_BYTES - priorTotalBytes;
    const stable = await readStableFile(abs, rel, realRoot, st, Math.min(maxFileBytes, maxTotalBytes));
    if (!stable.ok) return stable.error;
    const buf = stable.bytes;
    const actualError = validateAssetFile(rel, buf.byteLength);
    if (actualError) {
      state.totalBytes -= st.size;
      return actualError;
    }
    state.totalBytes += buf.byteLength - st.size;
    if (state.totalBytes > MAX_PACK_BYTES) {
      return `PackTooLarge: ${state.totalBytes} > MAX_PACK_BYTES (${MAX_PACK_BYTES})`;
    }
    out.set(rel, new Uint8Array(buf));
  }
  return null;
}

/**
 * Load a pack from a filesystem directory (Node CLI).
 */
export async function loadPackFromDirectory(dir: string): Promise<LoadResult> {
  let resolved: string;
  try {
    resolved = path.resolve(dir);
  } catch (err) {
    return {
      ok: false,
      error: `InvalidDirectory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let st;
  try {
    st = await lstat(resolved);
  } catch {
    return { ok: false, error: `DirectoryNotFound: ${resolved}` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, error: `UnsafeSymlink: ${resolved}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `NotADirectory: ${resolved}` };
  }
  let realRoot: string;
  try {
    realRoot = await realpath(resolved);
  } catch (err) {
    return {
      ok: false,
      error: `DirectoryReadFailed: ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const files = new Map<string, Uint8Array>();
  let walkErr: string | null;
  try {
    walkErr = await walkDirectory(resolved, realRoot, resolved, files, { entries: 0, totalBytes: 0, pathKeys: new Set() }, new Set([realRoot]), 0);
  } catch (err) {
    return {
      ok: false,
      error: `DirectoryReadFailed: ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (walkErr) {
    return { ok: false, error: walkErr };
  }

  return loadPackFromFiles(files);
}
