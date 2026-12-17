import test from "node:test";
import assert from "node:assert/strict";
import {
  clearSessionCollectionMetadata,
  rememberSessionCollectionMetadata,
  sessionCollectionMetadata,
  type SessionCollectionMetadata,
} from "./collection-runtime.ts";

const HASH = "a".repeat(64);

test("keeps untrusted collection rights metadata in the current session only", () => {
  const metadata: SessionCollectionMetadata = {
    source: "url",
    distribution: { policy: "hosted", declared: true, owner: "<script>author</script>", license: "UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED" },
    contentHash: "b".repeat(64),
  };
  rememberSessionCollectionMetadata(HASH, metadata);
  const stored = sessionCollectionMetadata(HASH);
  assert.equal(stored?.source, "url");
  assert.equal(stored?.distribution.owner, "<script>author</script>");
  assert.equal(stored?.distribution.license, "UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED");
  clearSessionCollectionMetadata();
  assert.equal(sessionCollectionMetadata(HASH), undefined);
});

test("bounds session metadata and rejects unsafe provenance links", () => {
  rememberSessionCollectionMetadata(HASH, {
    source: "file",
    distribution: {
      policy: "local-only",
      declared: true,
      sourceUrl: "javascript:alert(1)",
      note: "x".repeat(1000),
    },
  });
  const stored = sessionCollectionMetadata(HASH);
  assert.equal(stored?.distribution.sourceUrl, undefined);
  assert.equal(stored?.distribution.note?.length, 200);
});
