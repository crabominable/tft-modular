export const API_VERSION = "1.0.0";
export const MAX_PACK_BYTES = 52_428_800;
export const MAX_UNITS = 256;
export const MAX_TRAITS = 64;
export const MAX_ABILITIES = 128;
export const MAX_ASSET_BYTES = 8_388_608;
/** Maximum number of non-directory files in a pack or cached file map. */
export const MAX_PACK_ENTRIES = 1_024;
/** Maximum UTF-16 code units allowed in a normalized pack path. */
export const MAX_PACK_PATH_LENGTH = 512;
/** Asset extensions allowed under assets/ per docs/asset-contract.md (PNG, WebP, sanitized SVG). */
export const ALLOWED_ASSET_EXTS = [".png", ".webp", ".svg"] as const;
/** MIME type expected for each allowed asset extension. */
export const ASSET_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};
/** Unit art must be square 1:1 within these bounds. */
export const MIN_ASSET_DIMENSION = 256;
export const MAX_ASSET_DIMENSION = 1024;
/** Full-body transparent PNG sprites have a separate, slightly larger budget. */
export const MAX_SPRITE_BYTES = 4_194_304;
export const MAX_SPRITE_DIMENSION = 1280;
export const MAX_SPRITE_PIXELS = 1_638_400;
