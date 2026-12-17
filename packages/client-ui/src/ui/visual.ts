const ART_VARIANTS = ["ember", "jade", "azure", "violet"] as const;

export type FallbackArtVariant = `art-${(typeof ART_VARIANTS)[number]}`;

/** Stable CSS-only art identity for packs that do not ship image assets. */
export function fallbackArtVariant(defId: string): FallbackArtVariant {
  let hash = 2166136261;
  for (let index = 0; index < defId.length; index++) {
    hash ^= defId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `art-${ART_VARIANTS[(hash >>> 0) % ART_VARIANTS.length]}`;
}
