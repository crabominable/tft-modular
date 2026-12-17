/**
 * Browser-safe entry: no node:fs / node:path.
 * Import from `@tft/plugin-loader/browser` in client-ui.
 */

export {
  API_VERSION,
  MAX_ASSET_BYTES,
  MAX_SPRITE_BYTES,
  MAX_SPRITE_DIMENSION,
  MAX_SPRITE_PIXELS,
  MAX_ABILITIES,
  MAX_PACK_BYTES,
  MAX_TRAITS,
  MAX_UNITS,
  ALLOWED_ASSET_EXTS,
  MAX_PACK_ENTRIES,
  MAX_PACK_PATH_LENGTH,
  assertPackFilesWithinLimits,
  assertWithinLimits,
  validateAssetFile,
} from "./limits.ts";
export type { PackCounts } from "./limits.ts";

export { isSafePackPath, unzipPackBytes } from "./zip.ts";
export type { UnzipResult } from "./zip.ts";

export { hashCanonicalPack, hashCanonicalBundle } from "./hash.ts";

export {
  DISTRIBUTION_POLICIES,
  DISTRIBUTION_SIDECAR_PATH,
  PUBLIC_STATIC_BUNDLE_POLICIES,
  defaultPackDistribution,
  isPublicBundleEligible,
  assertPublicBundleEligible,
  publicBundleRejectionReason,
  resolvePackDistribution,
} from "./distribution.ts";
export type { DistributionPolicy, PackDistribution } from "./distribution.ts";

export {
  validateManifestJson,
  validateUnitJson,
  validateTraitJson,
  validateAbilityJson,
  validatePluginBundle,
  normalizeExpectedHash,
} from "./validate.ts";
export type {
  ValidationResult,
  PluginBundleLike,
  PluginBundleValidationOptions,
  PluginBundleValidationResult,
} from "./validate.ts";

export { loadPackFromFiles, loadPackFromZip, loadPackFromJson } from "./load-core.ts";
export type {
  AbilityDef,
  LoadResult,
  Manifest,
  PluginPack,
  TraitDef,
  UnitDef,
} from "./load-core.ts";
