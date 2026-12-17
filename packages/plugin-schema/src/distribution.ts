/**
 * Distribution-policy contract for packs (sidecar/metadata only).
 *
 * A distribution policy NEVER changes engine semantics: it is declared in an
 * optional `distribution.json` sidecar file at the pack root, it is excluded
 * from the semantic `modHash` (which covers only manifest/units/traits/
 * abilities), and `validatePluginBundle` ignores it. Gameplay validation,
 * limits, asset rules and hashes behave identically with or without a
 * sidecar.
 *
 * Policy meanings (aligned with docs/open-collections.md content layers):
 * - `official`: project-owned L3 content (e.g. the original reference mod).
 *   Only `official` packs are eligible for the public static JSON bundle.
 * - `hosted`: approved for a hosted gallery/registry surface under that
 *   surface's own rules, distributed as ZIP. Per-surface approval never
 *   covers the default bundle, so `hosted` is NOT default-bundle eligible.
 * - `local-only`: L1 community pack for device-local use and direct
 *   friend-to-friend sharing. Not redistribution.
 * - `linked`: references external live sources at runtime instead of being a
 *   self-contained snapshot. Not publicly bundleable as a static snapshot.
 * - `metadata-indexed`: catalog/provenance index entry only (e.g. pack whose
 *   value is third-party metadata with UNVERIFIED provenance). Index the
 *   source; do not redistribute a byte snapshot.
 *
 * A pack directory/ZIP without a sidecar resolves to `local-only` with
 * `declared: false`: nothing reaches L3 by default.
 *
 * Layer rule (L1 free, L3 audited):
 * - L1/local use (`local-only`, undeclared, or any other non-`official`
 *   policy) NEVER requires author, license, or provenance metadata and is
 *   never prohibited: users and the community may create, import, and store
 *   third-party-IP packs locally. Requiring or refusing such metadata would
 *   wrongly gate local use.
 * - L3 public surface (`official` policy) REQUIRES auditable metadata for
 *   review: authorship/responsible party, rights declaration or license,
 *   origin/source URL when applicable, distribution review status, and the
 *   review date and/or version. An `official` sidecar missing any required
 *   piece is rejected with an explicit `InvalidDistribution` error.
 */

/** Sidecar filename read from the pack file map (never part of gameplay). */
export const DISTRIBUTION_SIDECAR_PATH = "distribution.json";

/** All known distribution policies. */
export const DISTRIBUTION_POLICIES = [
  "official",
  "local-only",
  "linked",
  "metadata-indexed",
  "hosted",
] as const;

export type DistributionPolicy = (typeof DISTRIBUTION_POLICIES)[number];

/**
 * Policies eligible for the public static JSON bundle (L3 default bundle).
 * Kept as a named set so a future task can extend it without redesign; each
 * L3 surface (gallery vs. registry vs. default bundle) needs its own recorded
 * rules, so today only `official` qualifies.
 */
export const PUBLIC_STATIC_BUNDLE_POLICIES: readonly DistributionPolicy[] = [
  "official",
] as const;

/** Short human-readable meaning per policy, used in rejection messages. */
export const DISTRIBUTION_POLICY_MEANINGS: Record<DistributionPolicy, string> = {
  official: "project-owned public content",
  "local-only": "local device use and direct friend-to-friend sharing only (L1), not redistribution",
  linked: "references external live sources instead of a self-contained snapshot",
  "metadata-indexed": "catalog/provenance index entry only, not a redistributable byte snapshot",
  hosted: "distributed as ZIP through its registered host/gallery surface, not the default bundle",
};

/** Remediation hint per ineligible policy, used in bundler rejections. */
export const DISTRIBUTION_POLICY_REMEDIATION: Record<
  Exclude<DistributionPolicy, "official">,
  string
> = {
  "local-only":
    "keep it local or share the ZIP directly; request L3 review before any public listing (see docs/open-collections.md)",
  linked:
    "freeze/pin the linked sources locally first, or distribute it as a linked reference instead of a static snapshot",
  "metadata-indexed":
    "distribute or index the referenced source; a static byte snapshot is not the distribution unit for index entries",
  hosted:
    "publish it through its registered host/gallery as ZIP; the default static bundle carries official packs only",
};

/** Optional ownership/licensing/review metadata carried by the sidecar (L3 review input). */
export type DistributionSidecar = {
  policy: DistributionPolicy;
  owner?: string;
  license?: string;
  contact?: string;
  note?: string;
  /** Origin/source URL, provided when the pack derives from an external source. */
  sourceUrl?: string;
  /** Distribution review status for the L3 surface (e.g. "approved"). Required for `official`. */
  reviewStatus?: string;
  /** Review date (YYYY-MM-DD). At least one of `reviewedAt`/`reviewVersion` is required for `official`. */
  reviewedAt?: string;
  /** Pack or review version the L3 review applies to. At least one of `reviewedAt`/`reviewVersion` is required for `official`. */
  reviewVersion?: string;
};

/**
 * Fields unconditionally required on an `official` sidecar.
 * `reviewedAt`/`reviewVersion` are required as an either-or pair
 * (see OFFICIAL_REVIEW_DATE_FIELDS).
 */
export const OFFICIAL_REQUIRED_FIELDS = [
  "owner",
  "license",
  "reviewStatus",
] as const;

/** Either-or date/version pair: at least one is required on `official`. */
export const OFFICIAL_REVIEW_DATE_FIELDS = [
  "reviewedAt",
  "reviewVersion",
] as const;

const MAX_META_LENGTH = 200;
const MAX_NOTE_LENGTH = 500;
const MAX_URL_LENGTH = 500;
const REVIEWED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidReviewedAt(value: string): boolean {
  if (!REVIEWED_AT_PATTERN.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m! - 1 &&
    date.getUTCDate() === d
  );
}

function isValidSourceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validate raw sidecar JSON without dependencies (this package is dep-free).
 * Returns the normalized sidecar or throws `InvalidDistribution: ...`.
 *
 * Local/non-official packs are never asked for authorship, license, or
 * provenance. An `official` sidecar missing auditable L3 metadata is
 * rejected with an explicit error naming every missing field.
 */
export function parseDistributionSidecar(data: unknown): DistributionSidecar {
  if (!isRecord(data)) {
    throw new Error("InvalidDistribution: distribution.json must be a JSON object");
  }
  const KNOWN_KEYS = [
    "policy",
    "owner",
    "license",
    "contact",
    "note",
    "sourceUrl",
    "reviewStatus",
    "reviewedAt",
    "reviewVersion",
  ];
  const unknownKeys = Object.keys(data).filter((key) => !KNOWN_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `InvalidDistribution: unknown field(s): ${unknownKeys.join(", ")}`,
    );
  }
  if (typeof data.policy !== "string" || !(DISTRIBUTION_POLICIES as readonly string[]).includes(data.policy)) {
    throw new Error(
      `InvalidDistribution: policy must be one of ${DISTRIBUTION_POLICIES.join(", ")}; got ${JSON.stringify(data.policy) ?? "missing"}`,
    );
  }
  const sidecar: DistributionSidecar = { policy: data.policy as DistributionPolicy };
  for (const key of ["owner", "license", "contact", "reviewStatus", "reviewVersion"] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length < 1 || value.length > MAX_META_LENGTH) {
      throw new Error(
        `InvalidDistribution: ${key} must be a non-empty string up to ${MAX_META_LENGTH} characters`,
      );
    }
    sidecar[key] = value;
  }
  if (data.note !== undefined) {
    if (typeof data.note !== "string" || data.note.length > MAX_NOTE_LENGTH) {
      throw new Error(
        `InvalidDistribution: note must be a string up to ${MAX_NOTE_LENGTH} characters`,
      );
    }
    sidecar.note = data.note;
  }
  if (data.sourceUrl !== undefined) {
    if (
      typeof data.sourceUrl !== "string" ||
      data.sourceUrl.length < 1 ||
      data.sourceUrl.length > MAX_URL_LENGTH ||
      !isValidSourceUrl(data.sourceUrl)
    ) {
      throw new Error(
        "InvalidDistribution: sourceUrl must be an http(s) URL up to " +
          `${MAX_URL_LENGTH} characters`,
      );
    }
    sidecar.sourceUrl = data.sourceUrl;
  }
  if (data.reviewedAt !== undefined) {
    if (typeof data.reviewedAt !== "string" || !isValidReviewedAt(data.reviewedAt)) {
      throw new Error(
        "InvalidDistribution: reviewedAt must be a valid calendar date in YYYY-MM-DD format",
      );
    }
    sidecar.reviewedAt = data.reviewedAt;
  }
  if (sidecar.policy === "official") {
    assertOfficialSidecarComplete(sidecar);
  }
  return sidecar;
}

/**
 * Reject an `official` sidecar missing auditable L3 metadata.
 * Throws `InvalidDistribution: ...` naming every missing field:
 * authorship (`owner`), rights/license (`license`), review status
 * (`reviewStatus`), and review date/version (at least one of
 * `reviewedAt`/`reviewVersion`). Never applied to non-official policies.
 */
export function assertOfficialSidecarComplete(sidecar: DistributionSidecar): void {
  if (sidecar.policy !== "official") return;
  const missing = (OFFICIAL_REQUIRED_FIELDS as readonly string[]).filter(
    (key) => sidecar[key as keyof DistributionSidecar] === undefined,
  );
  if (
    sidecar.reviewedAt === undefined &&
    sidecar.reviewVersion === undefined
  ) {
    missing.push("reviewedAt/reviewVersion");
  }
  if (missing.length > 0) {
    throw new Error(
      `InvalidDistribution: official policy requires auditable L3 metadata: missing ${missing.join(", ")}. ` +
        "Provide owner (authorship/responsible party), license (rights declaration or license), " +
        "reviewStatus (distribution review status), and reviewedAt (YYYY-MM-DD) and/or reviewVersion " +
        "(review date/version); add sourceUrl when the pack derives from an external source.",
    );
  }
}

/** Normalize a standalone policy id, throwing `InvalidDistributionPolicy` when unknown. */
export function normalizeDistributionPolicy(value: unknown): DistributionPolicy {
  if (typeof value !== "string" || !(DISTRIBUTION_POLICIES as readonly string[]).includes(value)) {
    throw new Error(
      `InvalidDistributionPolicy: must be one of ${DISTRIBUTION_POLICIES.join(", ")}`,
    );
  }
  return value as DistributionPolicy;
}

/** Whether a policy may ship in the public static JSON bundle (L3 default bundle). */
export function isPublicStaticBundlePolicy(policy: DistributionPolicy): boolean {
  return (PUBLIC_STATIC_BUNDLE_POLICIES as readonly string[]).includes(policy);
}
