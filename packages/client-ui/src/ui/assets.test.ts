// @ts-ignore
import test from "node:test";
// @ts-ignore
import assert from "node:assert/strict";
import {
  ScopedAssetResolver,
  createScopedAssetResolver,
  computeSha256,
  checkSvgSafety,
  type PinnedUnitArt,
} from "./assets.ts";
import { MAX_ASSET_BYTES } from "@tft/plugin-loader/browser";

const enc = new TextEncoder();

// Sample valid 1x1 PNG bytes
const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

// Sample valid WebP bytes (minimal RIFF container)
const SAMPLE_WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x4c, 0x0e, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00,
  0x00, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00,
]);

// Sample safe SVG bytes (512x512)
const SAMPLE_SVG_BYTES = enc.encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><circle cx="256" cy="256" r="200" fill="#e74c3c"/></svg>',
);

test("computeSha256 produces valid 64-character hex hash", () => {
  const hash = computeSha256(SAMPLE_PNG_BYTES);
  assert.equal(typeof hash, "string");
  assert.equal(hash.length, 64);
  assert.match(hash, /^[0-9a-f]{64}$/);
});

test("ScopedAssetResolver resolves valid unit art matching authoritative schema", () => {
  const file = "assets/units/scout.png";
  const sha256 = computeSha256(SAMPLE_PNG_BYTES);
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file,
      sha256,
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  const url = resolver.resolve("scout");

  assert.ok(url);
  assert.match(url as string, /^blob:/);
  assert.equal((url as string).startsWith("data:"), false, "Must not use data URLs");

  resolver.dispose();
});

test("ScopedAssetResolver supports SVG unit art and validates SVG safety", () => {
  const file = "assets/units/healer.svg";
  const sha256 = computeSha256(SAMPLE_SVG_BYTES);
  const files = new Map<string, Uint8Array>([[file, SAMPLE_SVG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    healer: {
      file,
      sha256,
      mime: "image/svg+xml",
      bytes: SAMPLE_SVG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  const url = resolver.resolve("healer");
  assert.ok(url?.startsWith("blob:"));
  resolver.dispose();
});

test("checkSvgSafety rejects unsafe scripts, event handlers, and foreignObjects", () => {
  const scriptSvg = enc.encode('<svg><script>alert(1)</script></svg>');
  assert.match(checkSvgSafety(scriptSvg) ?? "", /script|active|foreign/i);

  const eventSvg = enc.encode('<svg onload="alert(1)"><circle/></svg>');
  assert.match(checkSvgSafety(eventSvg) ?? "", /event/i);

  const foreignSvg = enc.encode('<svg><foreignObject><div>x</div></foreignObject></svg>');
  assert.match(checkSvgSafety(foreignSvg) ?? "", /foreign/i);

  assert.equal(checkSvgSafety(SAMPLE_SVG_BYTES), null);
});

test("ScopedAssetResolver caches and returns the exact same object URL on repeat calls", () => {
  const file = "assets/units/scout.png";
  const sha256 = computeSha256(SAMPLE_PNG_BYTES);
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file,
      sha256,
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  const url1 = resolver.resolve("scout");
  const url2 = resolver.resolve("scout");

  assert.equal(url1, url2);
  resolver.dispose();
});

test("ScopedAssetResolver resolves UnitDef object with art, art_url, or id/def_id", () => {
  const filePng = "assets/units/scout.png";
  const shaPng = computeSha256(SAMPLE_PNG_BYTES);
  const fileWebp = "assets/units/warden.webp";
  const shaWebp = computeSha256(SAMPLE_WEBP_BYTES);

  const files = new Map<string, Uint8Array>([
    [filePng, SAMPLE_PNG_BYTES],
    [fileWebp, SAMPLE_WEBP_BYTES],
  ]);

  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file: filePng,
      sha256: shaPng,
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);

  // Resolution via UnitDef with matching art_url
  const urlById = resolver.resolve({
    id: "scout",
    name: "Ember Scout",
    cost: 1,
    traits: ["emberkin"],
    art_url: filePng,
    stats: { hp: 500, atk: 45, range: 1, attack_speed_milli: 700 },
  });
  assert.ok(urlById?.startsWith("blob:"));

  // Resolution via def_id
  const urlByDefId = resolver.resolve({ def_id: "scout" });
  assert.equal(urlByDefId, urlById);

  // Resolution via inline unit.art record
  const urlByArt = resolver.resolve({
    id: "warden",
    art: {
      file: fileWebp,
      sha256: shaWebp,
      mime: "image/webp",
      bytes: SAMPLE_WEBP_BYTES.byteLength,
      width: 256,
      height: 256,
    },
  });
  assert.ok(urlByArt?.startsWith("blob:"));

  resolver.dispose();
});

test("ScopedAssetResolver returns null for unit without art (procedural fallback)", () => {
  const resolver = new ScopedAssetResolver(new Map(), {});
  assert.equal(resolver.resolve("unknown_unit"), null);
  assert.equal(resolver.resolve({ id: "unknown_unit", art_url: null }), null);
  resolver.dispose();
});

test("ScopedAssetResolver rejects non-square or out-of-range dimensions", () => {
  const file = "assets/units/bad_dim.png";
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadataNotSquare: Record<string, PinnedUnitArt> = {
    unit1: {
      file,
      sha256: computeSha256(SAMPLE_PNG_BYTES),
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 256, // Non-square
    },
  };

  const resolverNotSquare = new ScopedAssetResolver(files, metadataNotSquare);
  assert.equal(resolverNotSquare.resolve("unit1"), null);
  assert.throws(() => resolverNotSquare.resolveOrThrow("unit1"), /AssetNotSquare/);
  resolverNotSquare.dispose();

  const metadataOutOfRange: Record<string, PinnedUnitArt> = {
    unit2: {
      file,
      sha256: computeSha256(SAMPLE_PNG_BYTES),
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 128, // Less than MIN_ASSET_DIMENSION (256)
      height: 128,
    },
  };

  const resolverOutOfRange = new ScopedAssetResolver(files, metadataOutOfRange);
  assert.equal(resolverOutOfRange.resolve("unit2"), null);
  assert.throws(() => resolverOutOfRange.resolveOrThrow("unit2"), /AssetDimensionsOutOfRange/);
  resolverOutOfRange.dispose();
});

test("ScopedAssetResolver rejects JSON or unsupported file extensions for unit art", () => {
  const jsonPath = "assets/units/data.json";
  const jsonBytes = enc.encode('{"name": "test"}');
  const files = new Map<string, Uint8Array>([[jsonPath, jsonBytes]]);
  const metadata: Record<string, PinnedUnitArt> = {
    jsonUnit: {
      file: jsonPath,
      sha256: computeSha256(jsonBytes),
      mime: "application/json",
      bytes: jsonBytes.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  assert.equal(resolver.resolve("jsonUnit"), null);
  assert.throws(() => resolver.resolveOrThrow("jsonUnit"), /UnsupportedAssetType/);
  resolver.dispose();
});

test("ScopedAssetResolver rejects unsafe path traversal (.. or leading /)", () => {
  const badPath = "../secret.png";
  const files = new Map<string, Uint8Array>([[badPath, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    bad: {
      file: badPath,
      sha256: computeSha256(SAMPLE_PNG_BYTES),
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  assert.equal(resolver.resolve("bad"), null);
  assert.throws(() => resolver.resolveOrThrow("bad"), /UnsafePath/);
  resolver.dispose();
});

test("ScopedAssetResolver rejects mismatched or dangerous MIME types", () => {
  const file = "assets/units/scout.png";
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    badMime: {
      file,
      sha256: computeSha256(SAMPLE_PNG_BYTES),
      mime: "text/html",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  assert.equal(resolver.resolve("badMime"), null);
  assert.throws(() => resolver.resolveOrThrow("badMime"), /UnsupportedAssetType/);
  resolver.dispose();
});

test("ScopedAssetResolver rejects asset exceeding MAX_ASSET_BYTES", () => {
  const file = "assets/units/huge.png";
  const hugeBytes = new Uint8Array(MAX_ASSET_BYTES + 1);
  const files = new Map<string, Uint8Array>([[file, hugeBytes]]);
  const metadata: Record<string, PinnedUnitArt> = {
    huge: {
      file,
      sha256: computeSha256(hugeBytes),
      mime: "image/png",
      bytes: hugeBytes.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  assert.equal(resolver.resolve("huge"), null);
  assert.throws(() => resolver.resolveOrThrow("huge"), /AssetTooLarge/);
  resolver.dispose();
});

test("ScopedAssetResolver rejects byte length mismatch between metadata and file bytes", () => {
  const file = "assets/units/scout.png";
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file,
      sha256: computeSha256(SAMPLE_PNG_BYTES),
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength + 10,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  assert.equal(resolver.resolve("scout"), null);
  assert.throws(() => resolver.resolveOrThrow("scout"), /BytesMismatch/);
  resolver.dispose();
});

test("ScopedAssetResolver rejects hash mismatch (tampered content)", () => {
  const file = "assets/units/scout.png";
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file,
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(files, metadata);
  assert.equal(resolver.resolve("scout"), null);
  assert.throws(() => resolver.resolveOrThrow("scout"), /HashMismatch/);
  resolver.dispose();
});

test("ScopedAssetResolver handles missing asset file gracefully", () => {
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file: "assets/units/missing.png",
      sha256: "a".repeat(64),
      mime: "image/png",
      bytes: 100,
      width: 512,
      height: 512,
    },
  };

  const resolver = new ScopedAssetResolver(new Map(), metadata);
  assert.equal(resolver.resolve("scout"), null);
  assert.throws(() => resolver.resolveOrThrow("scout"), /MissingAssetFile/);
  resolver.dispose();
});

test("ScopedAssetResolver.dispose() revokes all created object URLs and prevents new resolutions", () => {
  const file = "assets/units/scout.png";
  const sha256 = computeSha256(SAMPLE_PNG_BYTES);
  const files = new Map<string, Uint8Array>([[file, SAMPLE_PNG_BYTES]]);
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file,
      sha256,
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  const revokedUrls: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke(url);
  };

  try {
    const resolver = new ScopedAssetResolver(files, metadata);
    const url = resolver.resolve("scout");
    assert.ok(url);
    assert.equal(revokedUrls.length, 0);

    resolver.dispose();

    assert.equal(revokedUrls.length, 1);
    assert.equal(revokedUrls[0], url);

    // After dispose, resolving returns null
    assert.equal(resolver.resolve("scout"), null);
    assert.throws(() => resolver.resolveOrThrow("scout"), /Disposed/);

    // Repeated dispose is safe (idempotent)
    resolver.dispose();
    assert.equal(revokedUrls.length, 1);
  } finally {
    URL.revokeObjectURL = originalRevoke;
  }
});

test("createScopedAssetResolver factory supports Record and Map files and options object", () => {
  const file = "assets/units/scout.png";
  const sha256 = computeSha256(SAMPLE_PNG_BYTES);
  const filesObj: Record<string, Uint8Array> = { [file]: SAMPLE_PNG_BYTES };
  const metadata: Record<string, PinnedUnitArt> = {
    scout: {
      file,
      sha256,
      mime: "image/png",
      bytes: SAMPLE_PNG_BYTES.byteLength,
      width: 512,
      height: 512,
    },
  };

  // Calling factory with (files, metadata)
  const resolver1 = createScopedAssetResolver(filesObj, metadata);
  const url1 = resolver1.resolve("scout");
  assert.ok(url1?.startsWith("blob:"));
  resolver1.dispose();

  // Calling factory with { files, metadata }
  const resolver2 = createScopedAssetResolver({ files: filesObj, metadata });
  const url2 = resolver2.resolve("scout");
  assert.ok(url2?.startsWith("blob:"));
  resolver2.dispose();
});
