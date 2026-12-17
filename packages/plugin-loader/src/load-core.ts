import {
  assertPackFilesWithinLimits,
  assertWithinLimits,
  validateAssetFile,
} from "./limits.ts";
import { sha256Hex, validateAssetBytes } from "./assets.ts";
import {
  validateAbilityJson,
  validateManifestJson,
  validateTraitJson,
  validateUnitJson,
  validatePluginBundle,
} from "./validate.ts";
import { isSafePackPath, unzipPackBytes } from "./zip.ts";
import type { ValidatedPluginBundle } from "./validate.ts";
import { hashCanonicalPack } from "./hash.ts";
import {
  resolvePackDistribution,
  type PackDistribution,
} from "./distribution.ts";

export type Manifest = {
  id: string;
  name: string;
  version: string;
  api_version: string;
  description?: string;
};

export type UnitDef = {
  id: string;
  name: string;
  cost: number;
  traits: string[];
  ability_id?: string | null;
  art_url?: string | null;
  art?: {
    file: string;
    sha256: string;
    bytes: number;
    mime: string;
    width: number;
    height: number;
  } | null;
  sprite?: {
    file: string;
    sha256: string;
    bytes: number;
    mime: "image/png";
    width: number;
    height: number;
    scale: number;
    ground_anchor: { x: number; y: number };
  } | null;
  stats: Record<string, number>;
};

export type TraitDef = {
  id: string;
  name: string;
  breakpoints: unknown[];
};

export type AbilityDef = {
  id: string;
  name: string;
  mana_cost?: number;
  trigger: string;
  targeting: unknown;
  effects: unknown[];
};

export type PluginPack = {
  manifest: Manifest;
  units: UnitDef[];
  traits: TraitDef[];
  abilities: AbilityDef[];
};

export type LoadResult =
  | {
      ok: true;
      pack: PluginPack;
      /** Semantic hash of the normalized PluginBundle representation. */
      modHash: string;
      /** Full file/content hash for file packs; JSON bundles are semantic-only. */
      contentHash?: string;
      files: Map<string, Uint8Array>;
      /**
       * Sidecar/metadata only: effective distribution policy resolved from the
       * optional `distribution.json` sidecar. Never affects gameplay,
       * validation, or `modHash`.
       */
      distribution?: PackDistribution;
    }
  | { ok: false; error: string };

/**
 * The validator has already enforced the schema at this boundary. Keep the
 * domain-specific loader contract in one place instead of repeating unsafe
 * assertions at each validated load path.
 */
function toPluginPack(value: ValidatedPluginBundle): PluginPack {
  return value as unknown as PluginPack;
}

function decodeJson(_pathKey: string, bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return JSON.parse(text);
}

function collectByPrefix(
  files: Map<string, Uint8Array>,
  prefix: string,
): [string, Uint8Array][] {
  const out: [string, Uint8Array][] = [];
  for (const [p, data] of files) {
    if (p.startsWith(prefix) && p.endsWith(".json") && !p.slice(prefix.length).includes("/")) {
      out.push([p, data]);
    }
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Verify every pinned `art` record against the pack file map: the file must
 * exist, and its bytes, MIME, dimensions and SHA-256 must match the pin.
 * Byte content was already sanitized in the file loop above; this binds the
 * declaration to the exact bytes being distributed.
 */
async function verifyPinnedArtBytes(
  units: UnitDef[],
  files: Map<string, Uint8Array>,
): Promise<string | null> {
  for (const unit of units) {
    const pin = unit.art;
    if (pin === null || pin === undefined) continue;
    const data = files.get(pin.file);
    if (!data) {
      return `MissingPinnedAsset: unit ${unit.id} pins ${pin.file} which is not in the pack`;
    }
    if (data.byteLength !== pin.bytes) {
      return `AssetBytesMismatch: unit ${unit.id} pins ${pin.file} at ${pin.bytes} bytes, got ${data.byteLength}`;
    }
    const content = validateAssetBytes(pin.file, data);
    if (!content.ok) return content.error;
    if (content.mime !== pin.mime) {
      return `AssetMimeMismatch: unit ${unit.id} pins ${pin.file} as ${pin.mime}, got ${content.mime}`;
    }
    if (content.width !== pin.width || content.height !== pin.height) {
      return `AssetDimensionsMismatch: unit ${unit.id} pins ${pin.file} at ${pin.width}x${pin.height}, got ${content.width}x${content.height}`;
    }
    const digest = await sha256Hex(data);
    if (digest !== pin.sha256.toLowerCase()) {
      return `AssetHashMismatch: unit ${unit.id} pins ${pin.file} with sha256 ${pin.sha256}, got ${digest}`;
    }
  }
  return null;
}

async function verifyPinnedSpriteBytes(
  units: UnitDef[],
  files: Map<string, Uint8Array>,
): Promise<string | null> {
  for (const unit of units) {
    const pin = unit.sprite;
    if (pin === null || pin === undefined) continue;
    const data = files.get(pin.file);
    if (!data) return `MissingPinnedSprite: unit ${unit.id} pins ${pin.file} which is not in the pack`;
    if (data.byteLength !== pin.bytes) {
      return `SpriteBytesMismatch: unit ${unit.id} pins ${pin.file} at ${pin.bytes} bytes, got ${data.byteLength}`;
    }
    const content = validateAssetBytes(pin.file, data);
    if (!content.ok) return content.error;
    if (content.mime !== pin.mime) {
      return `SpriteMimeMismatch: unit ${unit.id} pins ${pin.file} as ${pin.mime}, got ${content.mime}`;
    }
    if (content.width !== pin.width || content.height !== pin.height) {
      return `SpriteDimensionsMismatch: unit ${unit.id} pins ${pin.file} at ${pin.width}x${pin.height}, got ${content.width}x${content.height}`;
    }
    const digest = await sha256Hex(data);
    if (digest !== pin.sha256.toLowerCase()) {
      return `SpriteHashMismatch: unit ${unit.id} pins ${pin.file} with sha256 ${pin.sha256}, got ${digest}`;
    }
  }
  return null;
}

/**
 * Assemble, schema-validate, cross-link, and hash a pack from an in-memory file map.
 */
export async function loadPackFromFiles(
  files: Map<string, Uint8Array>,
): Promise<LoadResult> {
  try {
    assertPackFilesWithinLimits(files);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  let totalBytes = 0;
  for (const [p, data] of files) {
    if (!isSafePackPath(p)) {
      return { ok: false, error: `UnsafePackPath: ${p}` };
    }
    const assetError = validateAssetFile(p, data.byteLength);
    if (assetError) return { ok: false, error: assetError };
    if (p.startsWith("assets/")) {
      const content = validateAssetBytes(p, data);
      if (!content.ok) return { ok: false, error: content.error };
    }
    totalBytes += data.byteLength;
  }

  if (!files.has("manifest.json")) {
    return { ok: false, error: "Missing manifest.json" };
  }

  let manifestRaw: unknown;
  try {
    manifestRaw = decodeJson("manifest.json", files.get("manifest.json")!);
  } catch (err) {
    return {
      ok: false,
      error: `InvalidJson manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const manifestResult = validateManifestJson(manifestRaw);
  if (!manifestResult.ok) {
    return {
      ok: false,
      error: `InvalidManifest: ${manifestResult.errors.join("; ")}`,
    };
  }
  const manifest = manifestResult.value as Manifest;

  const units: UnitDef[] = [];
  const traits: TraitDef[] = [];
  const abilities: AbilityDef[] = [];
  const seenUnitIds = new Set<string>();
  const seenTraitIds = new Set<string>();
  const seenAbilityIds = new Set<string>();

  for (const [filePath, data] of collectByPrefix(files, "units/")) {
    let raw: unknown;
    try {
      raw = decodeJson(filePath, data);
    } catch (err) {
      return {
        ok: false,
        error: `InvalidJson ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const result = validateUnitJson(raw);
    if (!result.ok) {
      return {
        ok: false,
        error: `InvalidUnit ${filePath}: ${result.errors.join("; ")}`,
      };
    }
    const unit = result.value as UnitDef;
    if (seenUnitIds.has(unit.id)) {
      return { ok: false, error: `DuplicateUnitId: ${unit.id}` };
    }
    seenUnitIds.add(unit.id);
    units.push(unit);
  }

  for (const [filePath, data] of collectByPrefix(files, "traits/")) {
    let raw: unknown;
    try {
      raw = decodeJson(filePath, data);
    } catch (err) {
      return {
        ok: false,
        error: `InvalidJson ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const result = validateTraitJson(raw);
    if (!result.ok) {
      return {
        ok: false,
        error: `InvalidTrait ${filePath}: ${result.errors.join("; ")}`,
      };
    }
    const trait = result.value as TraitDef;
    if (seenTraitIds.has(trait.id)) {
      return { ok: false, error: `DuplicateTraitId: ${trait.id}` };
    }
    seenTraitIds.add(trait.id);
    traits.push(trait);
  }

  for (const [filePath, data] of collectByPrefix(files, "abilities/")) {
    let raw: unknown;
    try {
      raw = decodeJson(filePath, data);
    } catch (err) {
      return {
        ok: false,
        error: `InvalidJson ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const result = validateAbilityJson(raw);
    if (!result.ok) {
      return {
        ok: false,
        error: `InvalidAbility ${filePath}: ${result.errors.join("; ")}`,
      };
    }
    const ability = result.value as AbilityDef;
    if (seenAbilityIds.has(ability.id)) {
      return { ok: false, error: `DuplicateAbilityId: ${ability.id}` };
    }
    seenAbilityIds.add(ability.id);
    abilities.push(ability);
  }

  try {
    assertWithinLimits(
      { units: units.length, traits: traits.length, abilities: abilities.length },
      totalBytes,
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const bundleResult = await validatePluginBundle({
    manifest,
    units,
    traits,
    abilities,
  });
  if (!bundleResult.ok) {
    return { ok: false, error: bundleResult.errors.join("; ") };
  }
  const pinError = await verifyPinnedArtBytes(bundleResult.value.units as UnitDef[], files);
  if (pinError) {
    return { ok: false, error: pinError };
  }
  const spritePinError = await verifyPinnedSpriteBytes(bundleResult.value.units as UnitDef[], files);
  if (spritePinError) return { ok: false, error: spritePinError };
  let distribution: PackDistribution;
  try {
    distribution = resolvePackDistribution(files);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const modHash = bundleResult.modHash;
  const contentHash = await hashCanonicalPack(files);
  return {
    ok: true,
    pack: toPluginPack(bundleResult.value),
    modHash,
    contentHash,
    files,
    distribution,
  };
}

/** Load and validate an already-decoded JSON PluginBundle. */
export async function loadPackFromJson(data: unknown): Promise<LoadResult> {
  const result = await validatePluginBundle(data);
  if (!result.ok) return { ok: false, error: result.errors.join("; ") };
  return {
    ok: true,
    pack: toPluginPack(result.value),
    modHash: result.modHash,
    files: new Map(),
    distribution: { policy: "local-only", declared: false },
  };
}

/**
 * Load a pack from zip bytes (browser / CLI).
 */
export async function loadPackFromZip(bytes: Uint8Array): Promise<LoadResult> {
  const unzipped = unzipPackBytes(bytes);
  if (!unzipped.ok) {
    return { ok: false, error: unzipped.error };
  }
  return loadPackFromFiles(unzipped.files);
}
