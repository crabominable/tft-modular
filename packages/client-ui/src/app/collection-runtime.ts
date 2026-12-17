import type { PackDistribution } from "@tft/plugin-loader/browser";
import type { CollectionRecord } from "./persistence.ts";

/**
 * Provenance is intentionally a session concern. It can contain untrusted
 * author/IP text and is never written to canonical localStorage state.
 */
export type SessionCollectionMetadata = {
  source: CollectionRecord["source"];
  distribution: PackDistribution;
  contentHash?: string;
};

const MAX_METADATA_TEXT = 200;
const MAX_SESSION_COLLECTIONS = 200;
const metadataByHash = new Map<string, SessionCollectionMetadata>();

function bounded(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.slice(0, MAX_METADATA_TEXT);
}

function safeSourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_METADATA_TEXT || /\s/.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function validHash(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

function sanitizeDistribution(value: PackDistribution): PackDistribution {
  const distribution: PackDistribution = {
    policy: value.policy,
    declared: value.declared === true,
  };
  const owner = bounded(value.owner);
  const license = bounded(value.license);
  const reviewStatus = bounded(value.reviewStatus);
  const contact = bounded(value.contact);
  const reviewedAt = bounded(value.reviewedAt);
  const reviewVersion = bounded(value.reviewVersion);
  const note = bounded(value.note);
  const sourceUrl = safeSourceUrl(value.sourceUrl);
  if (owner) distribution.owner = owner;
  if (license) distribution.license = license;
  if (reviewStatus) distribution.reviewStatus = reviewStatus;
  if (contact) distribution.contact = contact;
  if (reviewedAt) distribution.reviewedAt = reviewedAt;
  if (reviewVersion) distribution.reviewVersion = reviewVersion;
  if (note) distribution.note = note;
  if (sourceUrl) distribution.sourceUrl = sourceUrl;
  return distribution;
}

/** Remember untrusted provenance in memory for this tab/session only. */
export function rememberSessionCollectionMetadata(hash: string, metadata: SessionCollectionMetadata): void {
  if (!validHash(hash)) return;
  metadataByHash.set(hash.toLowerCase(), {
    source: metadata.source,
    distribution: sanitizeDistribution(metadata.distribution),
    ...(validHash(metadata.contentHash ?? "") ? { contentHash: metadata.contentHash!.toLowerCase() } : {}),
  });
  while (metadataByHash.size > MAX_SESSION_COLLECTIONS) {
    const oldest = metadataByHash.keys().next().value;
    if (typeof oldest === "string") metadataByHash.delete(oldest);
    else break;
  }
}

/** Read a defensive copy; callers cannot mutate session state or metadata. */
export function sessionCollectionMetadata(hash: string): SessionCollectionMetadata | undefined {
  const found = metadataByHash.get(hash.toLowerCase());
  if (!found) return undefined;
  return {
    source: found.source,
    distribution: { ...found.distribution },
    ...(found.contentHash ? { contentHash: found.contentHash } : {}),
  };
}

export function clearSessionCollectionMetadata(): void {
  metadataByHash.clear();
}
