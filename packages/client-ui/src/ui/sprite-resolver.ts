import type { PluginBundle } from "../types.ts";
import type { ScopedAssetResolver } from "./assets.ts";

const PUBLIC_REFERENCE_SPRITES = new Set(["ember_scout", "mist_healer", "stone_warden"]);

/**
 * Prefer bytes verified from the loaded pack. The public sample pack ships its
 * PNG files beside the app, so its three pinned figures have a same-origin
 * static fallback when the JSON-only reference bundle is loaded.
 */
export function resolveUnitSpriteUrl(
  bundle: PluginBundle,
  resolver: ScopedAssetResolver | null,
  unitId: string,
  documentRef: Document,
): string | null {
  const unit = bundle.units.find((entry) => entry.id === unitId);
  if (!unit?.sprite) return null;

  const packedUrl = resolver?.resolveSprite(unitId);
  if (packedUrl) return packedUrl;

  if (
    bundle.manifest.id !== "reference_embers" ||
    !PUBLIC_REFERENCE_SPRITES.has(unitId) ||
    unit.sprite.file !== `assets/sprites/${unitId}.png` ||
    unit.sprite.mime !== "image/png" ||
    !/^[0-9a-f]{64}$/.test(unit.sprite.sha256)
  ) return null;

  return new URL(`/assets/sprites/${unitId}.png`, documentRef.baseURI).href;
}
