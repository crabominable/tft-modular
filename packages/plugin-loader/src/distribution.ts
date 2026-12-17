/**
 * Pack distribution resolution (sidecar/metadata only, never gameplay).
 *
 * Reads the optional `distribution.json` sidecar from a pack file map and
 * resolves the effective policy. No sidecar defaults to `local-only` with
 * `declared: false` (nothing reaches L3 by default). A malformed sidecar
 * fails closed with `InvalidDistribution: ...`; valid gameplay is never
 * reinterpreted by this module and `modHash` never covers the sidecar.
 */
import {
  DISTRIBUTION_POLICIES,
  DISTRIBUTION_POLICY_MEANINGS,
  DISTRIBUTION_POLICY_REMEDIATION,
  DISTRIBUTION_SIDECAR_PATH,
  OFFICIAL_REQUIRED_FIELDS,
  OFFICIAL_REVIEW_DATE_FIELDS,
  PUBLIC_STATIC_BUNDLE_POLICIES,
  assertOfficialSidecarComplete,
  isPublicStaticBundlePolicy,
  normalizeDistributionPolicy,
  parseDistributionSidecar,
  type DistributionPolicy,
  type DistributionSidecar,
} from "@tft/plugin-schema";

export {
  DISTRIBUTION_POLICIES,
  DISTRIBUTION_POLICY_MEANINGS,
  DISTRIBUTION_POLICY_REMEDIATION,
  DISTRIBUTION_SIDECAR_PATH,
  OFFICIAL_REQUIRED_FIELDS,
  OFFICIAL_REVIEW_DATE_FIELDS,
  PUBLIC_STATIC_BUNDLE_POLICIES,
  assertOfficialSidecarComplete,
  isPublicStaticBundlePolicy,
  normalizeDistributionPolicy,
  parseDistributionSidecar,
};
export type { DistributionPolicy, DistributionSidecar };

/** Effective distribution state attached to a loaded pack (metadata only). */
export type PackDistribution = DistributionSidecar & {
  /** Whether a `distribution.json` sidecar was present in the pack. */
  declared: boolean;
};

/** Default policy when no sidecar is declared: L1 local-only. */
export function defaultPackDistribution(): PackDistribution {
  return { policy: "local-only", declared: false };
}

/**
 * Resolve the distribution policy from a pack file map.
 * Throws `InvalidDistribution: ...` when a declared sidecar is not valid JSON
 * or violates the sidecar contract.
 */
export function resolvePackDistribution(
  files: Map<string, Uint8Array>,
): PackDistribution {
  const raw = files.get(DISTRIBUTION_SIDECAR_PATH);
  if (raw === undefined) return defaultPackDistribution();
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch (err) {
    throw new Error(
      `InvalidDistribution: ${DISTRIBUTION_SIDECAR_PATH} is not valid UTF-8 JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { ...parseDistributionSidecar(data), declared: true };
}

/** Whether this resolved distribution may ship in the public static bundle. */
export function isPublicBundleEligible(distribution: PackDistribution): boolean {
  return isPublicStaticBundlePolicy(distribution.policy);
}

/**
 * Explainable rejection for packs that must not ship in the public static
 * JSON bundle (L3 default bundle). Returns null when eligible.
 */
export function publicBundleRejectionReason(
  packId: string,
  distribution: PackDistribution,
): string | null {
  if (isPublicBundleEligible(distribution)) return null;
  const meaning = DISTRIBUTION_POLICY_MEANINGS[distribution.policy];
  if (!distribution.declared) {
    return (
      `PackNotDistributable: pack '${packId}' has no ${DISTRIBUTION_SIDECAR_PATH} sidecar ` +
        `(defaults to 'local-only': ${DISTRIBUTION_POLICY_MEANINGS["local-only"]}); ` +
        `the public static bundle only ships '${PUBLIC_STATIC_BUNDLE_POLICIES.join(", ")}' packs. ` +
        `Add a ${DISTRIBUTION_SIDECAR_PATH} sidecar declaring {"policy": "official"} after L3 review ` +
        `(see docs/open-collections.md), then rebuild.`
    );
  }
  const remediation =
    DISTRIBUTION_POLICY_REMEDIATION[
      distribution.policy as Exclude<DistributionPolicy, "official">
    ];
  return (
    `PackNotDistributable: pack '${packId}' declares distribution policy ` +
      `'${distribution.policy}' (${meaning}); the public static bundle only ships ` +
      `'${PUBLIC_STATIC_BUNDLE_POLICIES.join(", ")}' packs. ${remediation}.`
  );
}

/** Throw the explainable rejection when the pack is not publicly bundleable. */
export function assertPublicBundleEligible(
  packId: string,
  distribution: PackDistribution,
): void {
  const reason = publicBundleRejectionReason(packId, distribution);
  if (reason) throw new Error(reason);
}
