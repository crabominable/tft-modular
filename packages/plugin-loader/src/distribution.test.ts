import test from "node:test";
import assert from "node:assert/strict";
import {
  DISTRIBUTION_POLICIES,
  DISTRIBUTION_SIDECAR_PATH,
  PUBLIC_STATIC_BUNDLE_POLICIES,
  assertPublicBundleEligible,
  defaultPackDistribution,
  isPublicBundleEligible,
  normalizeDistributionPolicy,
  parseDistributionSidecar,
  publicBundleRejectionReason,
  resolvePackDistribution,
} from "./distribution.ts";
import { loadPackFromFiles } from "./load-core.ts";

const enc = new TextEncoder();

function manifestFiles(sidecar?: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>([
    [
      "manifest.json",
      enc.encode(
        JSON.stringify({
          id: "dist_pack",
          name: "Distribution Pack",
          version: "0.1.0",
          api_version: "1.0.0",
        }),
      ),
    ],
  ]);
  if (sidecar !== undefined) files.set(DISTRIBUTION_SIDECAR_PATH, enc.encode(sidecar));
  return files;
}

test("contract distinguishes the five distribution policies", () => {
  assert.deepEqual([...DISTRIBUTION_POLICIES].sort(), [
    "hosted",
    "linked",
    "local-only",
    "metadata-indexed",
    "official",
  ]);
});

test("only official packs are eligible for the public static bundle", () => {
  assert.deepEqual([...PUBLIC_STATIC_BUNDLE_POLICIES], ["official"]);
  for (const policy of DISTRIBUTION_POLICIES) {
    assert.equal(
      isPublicBundleEligible({ policy, declared: true }),
      policy === "official",
      policy,
    );
  }
});

test("packs without a sidecar default to undeclared local-only", () => {
  assert.deepEqual(defaultPackDistribution(), { policy: "local-only", declared: false });
  assert.deepEqual(resolvePackDistribution(new Map()), {
    policy: "local-only",
    declared: false,
  });
});

test("resolves each declared policy with its metadata", () => {
  const resolved = resolvePackDistribution(
    manifestFiles(JSON.stringify({ policy: "hosted", owner: "Acme", license: "CC-BY-4.0" })),
  );
  assert.deepEqual(resolved, {
    policy: "hosted",
    owner: "Acme",
    license: "CC-BY-4.0",
    declared: true,
  });
});

test("rejects malformed sidecars without touching gameplay validation", () => {
  for (const bad of [
    "{not json",
    "[1,2]",
    JSON.stringify({ policy: "galactic" }),
    JSON.stringify({ policy: "official", license: "x".repeat(201) }),
    JSON.stringify({ policy: "official", surprise: true }),
  ]) {
    assert.throws(() => resolvePackDistribution(manifestFiles(bad)), /InvalidDistribution/, bad);
  }
});

test("normalizeDistributionPolicy accepts only known policies", () => {
  assert.equal(normalizeDistributionPolicy("linked"), "linked");
  assert.throws(() => normalizeDistributionPolicy("unknown"), /InvalidDistributionPolicy/);
  assert.throws(() => normalizeDistributionPolicy(null), /InvalidDistributionPolicy/);
});

test("parseDistributionSidecar keeps metadata bounds tight", () => {
  assert.deepEqual(parseDistributionSidecar({ policy: "hosted" }), { policy: "hosted" });
  assert.throws(() => parseDistributionSidecar({ policy: "hosted", owner: "" }), /InvalidDistribution/);
  assert.throws(
    () => parseDistributionSidecar({ policy: "hosted", note: "x".repeat(501) }),
    /InvalidDistribution/,
  );
});

const COMPLETE_OFFICIAL = {
  policy: "official",
  owner: "TFT Modular",
  license: "Original project-owned content (see LICENSE)",
  reviewStatus: "approved",
  reviewedAt: "2026-09-06",
};

test("local and non-official packs never require author, license, or provenance", () => {
  assert.deepEqual(resolvePackDistribution(new Map()), {
    policy: "local-only",
    declared: false,
  });
  for (const policy of ["local-only", "linked", "metadata-indexed", "hosted"] as const) {
    assert.deepEqual(parseDistributionSidecar({ policy }), { policy });
    assert.deepEqual(resolvePackDistribution(manifestFiles(JSON.stringify({ policy }))), {
      policy,
      declared: true,
    });
  }
});

test("incomplete official sidecars are rejected with explicit missing fields", () => {
  assert.throws(
    () => parseDistributionSidecar({ policy: "official" }),
    /InvalidDistribution: official policy requires auditable L3 metadata: missing owner, license, reviewStatus, reviewedAt\/reviewVersion/,
  );
  assert.throws(
    () =>
      parseDistributionSidecar({
        policy: "official",
        owner: "TFT Modular",
        license: "Original project-owned content",
        reviewStatus: "approved",
      }),
    /missing reviewedAt\/reviewVersion/,
  );
  assert.throws(
    () => resolvePackDistribution(manifestFiles(JSON.stringify({ policy: "official" }))),
    /InvalidDistribution: official policy requires auditable L3 metadata/,
  );
});

test("complete official sidecars pass with date or version review anchor", () => {
  assert.deepEqual(parseDistributionSidecar(COMPLETE_OFFICIAL), COMPLETE_OFFICIAL);
  const versionAnchored = {
    policy: "official",
    owner: "TFT Modular",
    license: "Original project-owned content",
    reviewStatus: "approved",
    reviewVersion: "0.1.0",
  };
  assert.deepEqual(parseDistributionSidecar(versionAnchored), versionAnchored);
  assert.deepEqual(
    resolvePackDistribution(manifestFiles(JSON.stringify(COMPLETE_OFFICIAL))),
    { ...COMPLETE_OFFICIAL, declared: true },
  );
});

test("sourceUrl and reviewedAt are format-validated when present", () => {
  assert.deepEqual(
    parseDistributionSidecar({ policy: "hosted", sourceUrl: "https://example.com/pack" }),
    { policy: "hosted", sourceUrl: "https://example.com/pack" },
  );
  for (const bad of [
    { policy: "hosted", sourceUrl: "not-a-url" },
    { policy: "hosted", sourceUrl: "ftp://example.com/pack" },
    { ...COMPLETE_OFFICIAL, sourceUrl: "example.com/pack" },
  ]) {
    assert.throws(() => parseDistributionSidecar(bad), /sourceUrl/, JSON.stringify(bad));
  }
  for (const bad of ["2026-9-6", "06/09/2026", "2026-02-30", "2026-13-01", "tomorrow"]) {
    assert.throws(
      () => parseDistributionSidecar({ ...COMPLETE_OFFICIAL, reviewedAt: bad }),
      /reviewedAt/,
      bad,
    );
  }
  assert.deepEqual(parseDistributionSidecar({ ...COMPLETE_OFFICIAL, reviewedAt: "2026-02-28" }), {
    ...COMPLETE_OFFICIAL,
    reviewedAt: "2026-02-28",
  });
});

test("rejection reasons name the pack, policy and remediation", () => {
  assert.equal(publicBundleRejectionReason("p", { policy: "official", declared: true }), null);
  for (const policy of ["local-only", "linked", "metadata-indexed", "hosted"] as const) {
    const reason = publicBundleRejectionReason("my_pack", { policy, declared: true });
    assert.match(reason ?? "", /PackNotDistributable/);
    assert.match(reason ?? "", /my_pack/);
    assert.match(reason ?? "", new RegExp(`'${policy}'`));
    assert.throws(() => assertPublicBundleEligible("my_pack", { policy, declared: true }), /PackNotDistributable/);
  }
  const undeclared = publicBundleRejectionReason("my_pack", defaultPackDistribution());
  assert.match(undeclared ?? "", /PackNotDistributable.*no distribution\.json sidecar/);
});

test("sidecar never changes the semantic modHash", async () => {
  const plain = await loadPackFromFiles(manifestFiles());
  const official = await loadPackFromFiles(
    manifestFiles(JSON.stringify(COMPLETE_OFFICIAL)),
  );
  const hosted = await loadPackFromFiles(
    manifestFiles(JSON.stringify({ policy: "hosted", owner: "Acme" })),
  );
  assert.equal(plain.ok, true);
  assert.equal(official.ok, true);
  assert.equal(hosted.ok, true);
  if (!plain.ok || !official.ok || !hosted.ok) return;
  assert.equal(official.modHash, plain.modHash);
  assert.equal(hosted.modHash, plain.modHash);
  assert.notEqual(official.contentHash, plain.contentHash);
  assert.deepEqual(official.distribution, { ...COMPLETE_OFFICIAL, declared: true });
  assert.deepEqual(plain.distribution, { policy: "local-only", declared: false });
});

test("loader fails closed on an incomplete official sidecar", async () => {
  const result = await loadPackFromFiles(
    manifestFiles(JSON.stringify({ policy: "official", owner: "TFT Modular" })),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /InvalidDistribution: official policy requires/);
});

test("loader fails closed on a malformed declared sidecar", async () => {
  const result = await loadPackFromFiles(manifestFiles("{nope"));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /InvalidDistribution/);
});
