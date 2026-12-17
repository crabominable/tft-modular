import {
  ALLOWED_ASSET_EXTS,
  ASSET_MIME_BY_EXT,
  MAX_ABILITIES,
  MAX_ASSET_BYTES,
  MAX_ASSET_DIMENSION,
  MAX_PACK_BYTES,
  MAX_PACK_ENTRIES,
  MAX_PACK_PATH_LENGTH,
  MAX_TRAITS,
  MAX_UNITS,
  MIN_ASSET_DIMENSION,
} from "@tft/plugin-schema";

export {
  API_VERSION,
  MAX_ASSET_BYTES,
  MAX_ABILITIES,
  MAX_PACK_BYTES,
  MAX_PACK_ENTRIES,
  MAX_PACK_PATH_LENGTH,
  MAX_TRAITS,
  MAX_UNITS,
  ALLOWED_ASSET_EXTS,
  ASSET_MIME_BY_EXT,
  MIN_ASSET_DIMENSION,
  MAX_ASSET_DIMENSION,
  MAX_SPRITE_BYTES,
  MAX_SPRITE_DIMENSION,
  MAX_SPRITE_PIXELS,
} from "@tft/plugin-schema";

export type PackCounts = {
  units: number;
  traits: number;
  abilities: number;
  entries?: number;
};

/** Validate the shared asset contract before a file is parsed, hashed, or cached. */
export function validateAssetFile(path: string, size: number): string | null {
  if (!path.startsWith("assets/")) return null;
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  if (!(ALLOWED_ASSET_EXTS as readonly string[]).includes(extension)) {
    return `UnsupportedAssetType: ${path}`;
  }
  if (!Number.isSafeInteger(size) || size < 0) {
    return `InvalidAssetSize: ${path}`;
  }
  if (size > MAX_ASSET_BYTES) {
    return `AssetTooLarge: ${path} ${size} > MAX_ASSET_BYTES (${MAX_ASSET_BYTES})`;
  }
  return null;
}

export function assertWithinLimits(counts: PackCounts, totalBytes: number): void {
  if (totalBytes > MAX_PACK_BYTES) {
    throw new Error(`PackTooLarge: ${totalBytes} > MAX_PACK_BYTES (${MAX_PACK_BYTES})`);
  }
  if (counts.units > MAX_UNITS) {
    throw new Error(`Too many units: ${counts.units} > MAX_UNITS (${MAX_UNITS})`);
  }
  if (counts.traits > MAX_TRAITS) {
    throw new Error(`Too many traits: ${counts.traits} > MAX_TRAITS (${MAX_TRAITS})`);
  }
  if (counts.abilities > MAX_ABILITIES) {
    throw new Error(
      `Too many abilities: ${counts.abilities} > MAX_ABILITIES (${MAX_ABILITIES})`,
    );
  }
  if (counts.entries !== undefined && counts.entries > MAX_PACK_ENTRIES) {
    throw new Error(`Too many pack entries: ${counts.entries} > MAX_PACK_ENTRIES (${MAX_PACK_ENTRIES})`);
  }
}

/** Enforce file-map resource bounds before parsing or hashing pack contents. */
export function assertPackFilesWithinLimits(
  files: Iterable<readonly [string, Uint8Array]>,
): void {
  let entries = 0;
  let totalBytes = 0;
  for (const [path, data] of files) {
    entries += 1;
    if (entries > MAX_PACK_ENTRIES) {
      throw new Error(`Too many pack entries: ${entries} > MAX_PACK_ENTRIES (${MAX_PACK_ENTRIES})`);
    }
    if (path.length > MAX_PACK_PATH_LENGTH) {
      throw new Error(`PackPathTooLong: ${path.length} > MAX_PACK_PATH_LENGTH (${MAX_PACK_PATH_LENGTH})`);
    }
    totalBytes += data.byteLength;
    if (totalBytes > MAX_PACK_BYTES) {
      throw new Error(`PackTooLarge: ${totalBytes} > MAX_PACK_BYTES (${MAX_PACK_BYTES})`);
    }
  }
}
