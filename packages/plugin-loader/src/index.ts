export {
  API_VERSION,
  MAX_ASSET_BYTES,
  MAX_ABILITIES,
  MAX_PACK_BYTES,
  MAX_TRAITS,
  MAX_UNITS,
  ALLOWED_ASSET_EXTS,
  ASSET_MIME_BY_EXT,
  MIN_ASSET_DIMENSION,
  MAX_ASSET_DIMENSION,
  MAX_PACK_ENTRIES,
  MAX_PACK_PATH_LENGTH,
  assertPackFilesWithinLimits,
  assertWithinLimits,
  validateAssetFile,
} from "./limits.ts";
export type { PackCounts } from "./limits.ts";

export { sha256Hex, validateAssetBytes, validateUnitArtReferences } from "./assets.ts";
export type { AssetBytesResult, AssetMetadata, ArtPinLike, UnitArtLike } from "./assets.ts";

export { isSafePackPath, unzipPackBytes } from "./zip.ts";
export type { UnzipResult } from "./zip.ts";

export { hashCanonicalPack, hashCanonicalBundle } from "./hash.ts";

export {
  DISTRIBUTION_POLICIES,
  DISTRIBUTION_POLICY_MEANINGS,
  DISTRIBUTION_POLICY_REMEDIATION,
  DISTRIBUTION_SIDECAR_PATH,
  PUBLIC_STATIC_BUNDLE_POLICIES,
  defaultPackDistribution,
  isPublicBundleEligible,
  isPublicStaticBundlePolicy,
  assertPublicBundleEligible,
  normalizeDistributionPolicy,
  parseDistributionSidecar,
  publicBundleRejectionReason,
  resolvePackDistribution,
} from "./distribution.ts";
export type {
  DistributionPolicy,
  DistributionSidecar,
  PackDistribution,
} from "./distribution.ts";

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
  ValidatedPluginBundle,
  PluginBundleValidationOptions,
  PluginBundleValidationResult,
} from "./validate.ts";

export {
  loadPackFromDirectory,
  loadPackFromZip,
  loadPackFromFiles,
  loadPackFromJson,
} from "./load.ts";
export type {
  AbilityDef,
  LoadResult,
  Manifest,
  PluginPack,
  TraitDef,
  UnitDef,
} from "./load.ts";
