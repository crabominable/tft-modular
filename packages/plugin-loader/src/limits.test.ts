import test from "node:test";
import assert from "node:assert/strict";
import { isSafePackPath } from "./zip.ts";
import { assertWithinLimits } from "./limits.ts";
import { MAX_PACK_BYTES, MAX_UNITS } from "@tft/plugin-schema";
import { MAX_PACK_ENTRIES, MAX_PACK_PATH_LENGTH } from "./limits.ts";
import { loadPackFromFiles } from "./load.ts";

test("rejects parent traversal", () => {
  assert.equal(isSafePackPath("../secret.json"), false);
  assert.equal(isSafePackPath("units/../../x"), false);
});

test("accepts normal relative paths", () => {
  assert.equal(isSafePackPath("units/ember_scout.json"), true);
});

test("rejects absolute, drive, backslash, empty segments", () => {
  assert.equal(isSafePackPath("/etc/passwd"), false);
  assert.equal(isSafePackPath("C:\\windows\\x"), false);
  assert.equal(isSafePackPath("units//double.json"), false);
  assert.equal(isSafePackPath(""), false);
  assert.equal(isSafePackPath("units/./x.json"), false);
});

test("assertWithinLimits rejects oversize pack and counts", () => {
  assert.throws(
    () =>
      assertWithinLimits(
        { units: 1, traits: 1, abilities: 1 },
        MAX_PACK_BYTES + 1,
      ),
    /MAX_PACK_BYTES|PackTooLarge|bytes/i,
  );
  assert.throws(
    () =>
      assertWithinLimits(
        { units: MAX_UNITS + 1, traits: 0, abilities: 0 },
        100,
      ),
    /MAX_UNITS|units/i,
  );
});

test("rejects paths exceeding the bounded pack path length", () => {
  assert.equal(isSafePackPath("x".repeat(MAX_PACK_PATH_LENGTH + 1)), false);
});

test("assertWithinLimits rejects too many pack entries", () => {
  assert.throws(
    () =>
      assertWithinLimits(
        { units: 0, traits: 0, abilities: 0, entries: MAX_PACK_ENTRIES + 1 },
        0,
      ),
    /MAX_PACK_ENTRIES|entries/i,
  );
});

test("loadPackFromFiles rejects oversized file maps before parsing", async () => {
  const files = new Map<string, Uint8Array>();
  for (let index = 0; index <= MAX_PACK_ENTRIES; index++) {
    files.set(`notes/${index}.txt`, new Uint8Array([1]));
  }
  const result = await loadPackFromFiles(files);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /MAX_PACK_ENTRIES|entries/i);
});

test("loadPackFromFiles rejects overlong paths before parsing", async () => {
  const files = new Map<string, Uint8Array>([
    [`${"x".repeat(MAX_PACK_PATH_LENGTH + 1)}.txt`, new Uint8Array([1])],
  ]);
  const result = await loadPackFromFiles(files);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /MAX_PACK_PATH_LENGTH|path/i);
});
