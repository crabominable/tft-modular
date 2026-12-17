import test from "node:test";
import assert from "node:assert/strict";
import {
  validateAssetBytes,
  validateUnitArtReferences,
} from "./assets.ts";
import { validatePluginBundle } from "./validate.ts";
import { loadPackFromFiles } from "./load-core.ts";

function pngBytes(width: number, height: number): Uint8Array {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13, false);
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  out[24] = 8;
  out[25] = 2;
  return out;
}

function validSvgBytes(size = 512): Uint8Array {
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="#fff"/></svg>`,
  );
}

function bundleWithUnit(unit: unknown) {
  return {
    manifest: { id: "art_pack", name: "Art Pack", version: "0.1.0", api_version: "1.0.0" },
    units: [unit],
    traits: [],
    abilities: [],
  };
}

function baseUnit(overrides: Record<string, unknown> = {}) {
  return {
    id: "unit",
    name: "Unit",
    cost: 1,
    traits: [],
    stats: { hp: 100, atk: 10, range: 1, attack_speed_milli: 500 },
    ...overrides,
  };
}

function artPin(overrides: Record<string, unknown> = {}) {
  return {
    file: "assets/unit.svg",
    sha256: "a".repeat(64),
    bytes: 100,
    mime: "image/svg+xml",
    width: 512,
    height: 512,
    ...overrides,
  };
}

// --- byte-level validation ---

test("accepts a square 512x512 PNG", () => {
  const result = validateAssetBytes("assets/icon.png", pngBytes(512, 512));
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual({ mime: result.mime, width: result.width, height: result.height }, { mime: "image/png", width: 512, height: 512 });
});

test("rejects non-square PNG assets", () => {
  const result = validateAssetBytes("assets/wide.png", pngBytes(512, 256));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /AssetNotSquare|dimension/i);
});

test("rejects PNG assets below 256px", () => {
  const result = validateAssetBytes("assets/tiny.png", pngBytes(128, 128));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /AssetDimensions|dimension/i);
});

test("rejects PNG assets above 1024px", () => {
  const result = validateAssetBytes("assets/huge.png", pngBytes(2048, 2048));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /AssetDimensions|dimension/i);
});

test("rejects PNG magic mismatch", () => {
  const bad = pngBytes(512, 512);
  bad[0] = 0x00;
  const result = validateAssetBytes("assets/icon.png", bad);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /AssetMimeMismatch|magic|mime/i);
});

test("accepts a clean square SVG and reports metadata", () => {
  const result = validateAssetBytes("assets/unit.svg", validSvgBytes());
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual({ mime: result.mime, width: result.width, height: result.height }, { mime: "image/svg+xml", width: 512, height: 512 });
});

test("rejects SVG containing script", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><script>alert(1)</script></svg>`);
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|script/i);
});

test("rejects SVG with inline event handlers", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" onclick="evil()"><rect width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|event/i);
});

test("rejects namespaced SVG active-content tags", () => {
  const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" width="512" height="512"><svg:script>alert(1)</svg:script></svg>');
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|script/i);
});

test("rejects SVG with external references", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><image href="https://example.com/x.png" width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects single-quoted external href", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><image href='https://example.com/x.png' width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects unquoted external href", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><image href=https://example.com/x.png width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects external href hidden behind a leading fragment href", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><use href="#ok"/><image href="https://example.com/x.png" width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects data: payload hrefs", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><image href="data:text/html,<script>alert(1)</script>" width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects entity-encoded external href", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><image href="&#104;&#116;&#116;&#112;&#115;&#58;//example.com/x.png" width="10" height="10"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects url() data payloads in style", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="10" height="10" style="fill:url(data:text/html,evil)"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("rejects protocol-relative url() references", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="10" height="10" fill="url(//example.com/x)"/></svg>`);
  const result = validateAssetBytes("assets/ext.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external/i);
});

test("accepts same-document url() fragment fills", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><rect width="512" height="512" fill="url(#g)"/></svg>`);
  const result = validateAssetBytes("assets/grad.svg", bytes);
  assert.equal(result.ok, true);
});

test("rejects handler elements", () => {
  const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><handler>evil()</handler></svg>`);
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg/i);
});

test("rejects DOCTYPE with external DTD", () => {
  const bytes = new TextEncoder().encode(`<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd"><svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#fff"/></svg>`);
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg/i);
});

test("rejects xml-stylesheet processing instructions", () => {
  const bytes = new TextEncoder().encode(`<?xml version="1.0"?><?xml-stylesheet href="https://example.com/evil.css" type="text/css"?><svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#fff"/></svg>`);
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg/i);
});

test("rejects entity-encoded external CSS imports", () => {
  const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><style>&#64;import "https://example.com/evil.css";</style><rect width="512" height="512"/></svg>');
  const result = validateAssetBytes("assets/evil.svg", bytes);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg|external|import/i);
});

test("rejects .json files under assets/", () => {
  const result = validateAssetBytes("assets/data.json", new TextEncoder().encode("{}"));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsupportedAssetType/);
});

// --- bundle-level pin rules ---

test("rejects remote art_url without a pinned art record", async () => {
  const result = await validatePluginBundle(
    bundleWithUnit(baseUnit({ art_url: "https://example.com/art.png" })),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /UnpinnedRemoteArt/);
});

test("rejects local assets/ art_url without a pinned art record", async () => {
  const result = await validatePluginBundle(
    bundleWithUnit(baseUnit({ art_url: "assets/unit.svg" })),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /UnpinnedArt/);
});

test("accepts remote art_url accompanied by a pinned art record", async () => {
  const result = await validatePluginBundle(
    bundleWithUnit(baseUnit({ art_url: "https://example.com/art.png", art: artPin() })),
  );
  assert.equal(result.ok, true);
});

test("accepts units without any art (procedural fallback)", async () => {
  const result = await validatePluginBundle(bundleWithUnit(baseUnit()));
  assert.equal(result.ok, true);
});

test("rejects non-square pinned art dimensions", async () => {
  const result = await validatePluginBundle(
    bundleWithUnit(baseUnit({ art: artPin({ width: 512, height: 256 }) })),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors.join("; "), /AssetNotSquare/);
});

test("validateUnitArtReferences flags mismatched pin file paths", () => {
  const error = validateUnitArtReferences(baseUnit({ art_url: "assets/other.svg", art: artPin() }) as never);
  assert.match(error ?? "", /AssetPinMismatch|pin/i);
});

// --- file-level hash verification ---

function packFilesWithArt(unit: unknown, artBytes: Uint8Array, artPath = "assets/unit.svg"): Map<string, Uint8Array> {
  const enc = new TextEncoder();
  return new Map([
    ["manifest.json", enc.encode(JSON.stringify({ id: "art_pack", name: "Art Pack", version: "0.1.0", api_version: "1.0.0" }))],
    ["units/unit.json", enc.encode(JSON.stringify(unit))],
    [artPath, artBytes],
  ]);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("loads a pack whose pinned art bytes match", async () => {
  const artBytes = validSvgBytes();
  const pin = { file: "assets/unit.svg", sha256: await sha256Hex(artBytes), bytes: artBytes.byteLength, mime: "image/svg+xml", width: 512, height: 512 };
  const result = await loadPackFromFiles(packFilesWithArt(baseUnit({ art: pin }), artBytes));
  assert.equal(result.ok, true);
});

test("rejects pinned art whose bytes were tampered", async () => {
  const artBytes = validSvgBytes();
  const pin = { file: "assets/unit.svg", sha256: "b".repeat(64), bytes: artBytes.byteLength, mime: "image/svg+xml", width: 512, height: 512 };
  const result = await loadPackFromFiles(packFilesWithArt(baseUnit({ art: pin }), artBytes));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /AssetHashMismatch/);
});

test("rejects pinned art whose file is missing", async () => {
  const pin = artPin();
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>([
    ["manifest.json", enc.encode(JSON.stringify({ id: "art_pack", name: "Art Pack", version: "0.1.0", api_version: "1.0.0" }))],
    ["units/unit.json", enc.encode(JSON.stringify(baseUnit({ art: pin })))],
  ]);
  const result = await loadPackFromFiles(files);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /MissingPinnedAsset/);
});

test("rejects asset bytes that fail MIME validation at load", async () => {
  const evil = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><script>x</script></svg>`);
  const pin = { file: "assets/unit.svg", sha256: await sha256Hex(evil), bytes: evil.byteLength, mime: "image/svg+xml", width: 512, height: 512 };
  const result = await loadPackFromFiles(packFilesWithArt(baseUnit({ art: pin }), evil));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafeSvg/);
});
