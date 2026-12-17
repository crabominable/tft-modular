import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { MAX_ASSET_BYTES, MAX_PACK_BYTES, MAX_PACK_ENTRIES, MAX_PACK_PATH_LENGTH } from "./limits.ts";
import { isSafePackPath, unzipPackBytes } from "./zip.ts";
import { loadPackFromZip } from "./load.ts";

const enc = new TextEncoder();

function minimalManifest(id = "mini") {
  return {
    id,
    name: "Mini",
    version: "0.1.0",
    api_version: "1.0.0",
  };
}

function minimalValidZipFiles(id = "mini"): Record<string, Uint8Array> {
  return {
    "manifest.json": enc.encode(JSON.stringify(minimalManifest(id))),
    "units/u.json": enc.encode(
      JSON.stringify({
        id: "u",
        name: "U",
        cost: 1,
        traits: ["t"],
        stats: { hp: 100, atk: 10, range: 1, attack_speed_milli: 500 },
      }),
    ),
    "traits/t.json": enc.encode(
      JSON.stringify({
        id: "t",
        name: "T",
        breakpoints: [{ min_units: 1, modifiers: [{ stat: "atk", amount: 1 }] }],
      }),
    ),
  };
}

function addDataDescriptor(zip: Uint8Array): Uint8Array {
  const source = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(source.getUint32(0, true), 0x04034b50);
  const compressedSize = source.getUint32(18, true);
  const uncompressedSize = source.getUint32(22, true);
  const crc = source.getUint32(14, true);
  const nameLength = source.getUint16(26, true);
  const extraLength = source.getUint16(28, true);
  const dataEnd = 30 + nameLength + extraLength + compressedSize;
  const eocd = zip.byteLength - 22;
  assert.equal(source.getUint32(eocd, true), 0x06054b50);
  const centralOffset = source.getUint32(eocd + 16, true);
  const descriptor = new Uint8Array(16);
  const descriptorView = new DataView(descriptor.buffer);
  descriptorView.setUint32(0, 0x08074b50, true);
  descriptorView.setUint32(4, crc, true);
  descriptorView.setUint32(8, compressedSize, true);
  descriptorView.setUint32(12, uncompressedSize, true);
  const out = new Uint8Array(zip.byteLength + descriptor.byteLength);
  out.set(zip.subarray(0, dataEnd), 0);
  out.set(descriptor, dataEnd);
  out.set(zip.subarray(dataEnd), dataEnd + descriptor.byteLength);
  const outView = new DataView(out.buffer);
  outView.setUint16(6, source.getUint16(6, true) | 0x0008, true);
  outView.setUint32(14, 0, true);
  outView.setUint32(18, 0, true);
  outView.setUint32(22, 0, true);
  outView.setUint32(out.byteLength - 22 + 16, centralOffset + descriptor.byteLength, true);
  return out;
}

test("rejects parent traversal in zip paths", () => {
  assert.equal(isSafePackPath("../x"), false);
});

test("unzipPackBytes rejects unsafe paths", () => {
  const zipped = zipSync({
    "../secret.json": enc.encode("{}"),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafePackPath/);
});

test("unzipPackBytes rejects absolute path entries", () => {
  const zipped = zipSync({
    "/etc/passwd": enc.encode("nope"),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafePackPath/);
});

test("unzipPackBytes rejects unsafe directory entries", () => {
  const zipped = zipSync({
    "../escape/": new Uint8Array(),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafePackPath/);
});

test("unzipPackBytes rejects oversize compressed input", () => {
  const huge = new Uint8Array(MAX_PACK_BYTES + 1);
  const result = unzipPackBytes(huge);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /PackTooLarge/);
});

test("unzipPackBytes rejects oversized uncompressed entries during preflight", () => {
  const zipped = zipSync({
    "docs/huge.bin": new Uint8Array(MAX_PACK_BYTES + 1),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /PackTooLarge|uncompressed/i);
});

test("unzipPackBytes rejects duplicate normalized paths during preflight", () => {
  const zipped = zipSync({
    "./manifest.json": enc.encode(JSON.stringify(minimalManifest())),
    "manifest.json": enc.encode(JSON.stringify(minimalManifest())),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /DuplicatePath/);
});

test("unzipPackBytes rejects too many entries during preflight", () => {
  const entries: Record<string, Uint8Array> = {};
  for (let index = 0; index <= MAX_PACK_ENTRIES; index++) {
    entries[`docs/${index}.txt`] = new Uint8Array([index & 0xff]);
  }
  const result = unzipPackBytes(zipSync(entries));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /MAX_PACK_ENTRIES|entries/i);
});

test("unzipPackBytes rejects an overlong path during preflight", () => {
  const path = `docs/${"x".repeat(MAX_PACK_PATH_LENGTH)}.txt`;
  const result = unzipPackBytes(zipSync({ [path]: new Uint8Array([1]) }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /MAX_PACK_PATH_LENGTH|path/i);
});

test("unzipPackBytes enforces asset extension and size limits during preflight", () => {
  const unsupported = unzipPackBytes(
    zipSync({ "assets/icon.gif": new Uint8Array([1]) }),
  );
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.match(unsupported.error, /UnsupportedAssetType/);

  const oversized = unzipPackBytes(
    zipSync({ "assets/icon.png": new Uint8Array(MAX_ASSET_BYTES + 1) }),
  );
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.match(oversized.error, /AssetTooLarge|MAX_ASSET_BYTES/);
});

test("unzipPackBytes rejects a file colliding with a directory entry", () => {
  const zipped = zipSync({
    "docs/": new Uint8Array(),
    docs: enc.encode("masquerade"),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /DuplicatePath/);
});

test("unzipPackBytes rejects backslash traversal entries", () => {
  const zipped = zipSync({
    "..\\secret.json": enc.encode("{}"),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafePackPath/);
});

test("unzipPackBytes rejects backslash-normalized duplicates", () => {
  const zipped = zipSync({
    "assets/icon.png": new Uint8Array([1]),
    "assets\\icon.png": new Uint8Array([2]),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /DuplicatePath/);
});

test("unzipPackBytes rejects case-folded duplicate paths", () => {
  const zipped = zipSync({
    "assets/icon.png": new Uint8Array([1]),
    "assets/ICON.PNG": new Uint8Array([2]),
  });
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /DuplicatePath/);
});

test("unzipPackBytes accepts ZIP data descriptors", () => {
  const zipped = addDataDescriptor(
    zipSync({ "docs/data.txt": enc.encode("descriptor payload") }),
  );
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(new TextDecoder().decode(result.files.get("docs/data.txt")), "descriptor payload");
  }
});

test("unzipPackBytes accepts safe nested files and reports size", () => {
  const zipped = zipSync(minimalValidZipFiles());
  const result = unzipPackBytes(zipped);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.files.has("manifest.json"), true);
    assert.equal(result.files.has("units/u.json"), true);
    assert.ok(result.totalBytes > 0);
    assert.ok(result.totalBytes <= MAX_PACK_BYTES);
  }
});

test("loadPackFromZip rejects pack with unsafe path", async () => {
  const zipped = zipSync({
    "manifest.json": enc.encode(JSON.stringify(minimalManifest("z"))),
    "../x": enc.encode("{}"),
  });
  const result = await loadPackFromZip(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /UnsafePackPath/);
});

test("loadPackFromZip rejects missing manifest", async () => {
  const zipped = zipSync({
    "units/u.json": enc.encode("{}"),
  });
  const result = await loadPackFromZip(zipped);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /manifest/i);
});

test("loadPackFromZip accepts minimal valid pack", async () => {
  const zipped = zipSync(minimalValidZipFiles("mini"));
  const result = await loadPackFromZip(zipped);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.pack.manifest.id, "mini");
    assert.equal(result.pack.units.length, 1);
    assert.equal(result.pack.traits.length, 1);
    assert.match(result.modHash, /^[0-9a-f]{64}$/);
    assert.match(result.contentHash, /^[0-9a-f]{64}$/);
    assert.notEqual(result.modHash, result.contentHash);
  }
});
