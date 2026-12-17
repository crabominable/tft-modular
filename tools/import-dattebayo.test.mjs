import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildCatalog,
  fetchCollection,
  hashCatalogSemantic,
  MAX_PAGE_SIZE,
  MAX_PAGES,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  MAX_RECORDS,
  normalizeCharacter,
  validatePageSize,
  writeCatalog,
} from "./import-dattebayo.mjs";

test("validates bounded importer page sizes", () => {
  assert.equal(validatePageSize(1), 1);
  assert.equal(validatePageSize(MAX_PAGE_SIZE), MAX_PAGE_SIZE);
  for (const value of [0, -1, 1.5, Number.NaN, MAX_PAGE_SIZE + 1, "10"]) {
    assert.throws(() => validatePageSize(value), /InvalidPageSize/);
  }
});

test("exposes bounded request and aggregate record budgets", () => {
  assert.ok(REQUEST_TIMEOUT_MS <= 15_000);
  assert.ok(MAX_RECORDS <= MAX_PAGES * MAX_PAGE_SIZE);
});

test("rejects an import that exceeds its aggregate record budget", async () => {
  await assert.rejects(
    () => fetchCollection({ pages: 2, pageSize: MAX_PAGE_SIZE, fetcher: async () => ({ total: 20_000, characters: Array.from({ length: MAX_PAGE_SIZE }, (_, index) => ({ id: index, name: `Unit ${index}` })) }) }),
    /ImportRecordLimitExceeded/,
  );
});

test("stops pagination before an unbounded source can exceed the page limit", async () => {
  let calls = 0;
  await assert.rejects(
    fetchCollection({ pageSize: 1, fetcher: async () => {
      calls += 1;
      return { characters: [{ id: calls, name: `Unit ${calls}` }], total: MAX_PAGES + 1 };
    } }),
    /ImportPageLimitExceeded/,
  );
  assert.equal(calls, MAX_PAGES);
});

test("rejects an oversized page response before normalizing records", async () => {
  await assert.rejects(
    fetchCollection({
      pageSize: 1,
      fetcher: async () => ({ characters: [{ id: 1, name: "x".repeat(MAX_RESPONSE_BYTES) }], total: 1 }),
    }),
    /ImportResponseTooLarge/,
  );
});

test("collection timestamps do not affect its semantic hash", () => {
  const records = [{ id: 1, name: "A" }];
  const first = buildCatalog(records, { fetchedAt: "2026-09-01T00:00:00.000Z" });
  const second = buildCatalog(records, { fetchedAt: "2026-09-07T00:00:00.000Z" });
  assert.equal(hashCatalogSemantic(first), hashCatalogSemantic(second));
});

test("normalizes catalog records without fabricating gameplay stats", () => {
  const result = normalizeCharacter({ id: 7, name: "Kakashi Hatake", images: ["https://example/image.png"], jutsu: ["Raikiri", "Raikiri"], natureType: ["Lightning Release"], rank: { ninjaRank: { PartI: "Jōnin" } }, personal: { clan: "Hatake", affiliation: ["Konohagakure", "ANBU"] } });
  assert.deepEqual(result, { id: "7-kakashi-hatake", sourceId: "7", name: "Kakashi Hatake", image: "https://example/image.png", jutsu: ["Raikiri"], natureType: ["Lightning Release"], rank: "Jōnin", clan: "Hatake", affiliation: "Konohagakure, ANBU" });
  assert.equal("stats" in result, false);
});

test("builds a playable starter pack with API provenance and manual balance", async () => {
  const { buildStarterPack } = await import("./import-dattebayo.mjs");
  const names = ["Naruto Uzumaki", "Sasuke Uchiha", "Sakura Haruno", "Kakashi Hatake", "Shikamaru Nara", "Gaara", "Hinata Hyuga", "Rock Lee", "Itachi Uchiha", "Jiraiya", "Tsunade", "Might Guy"];
  const pack = buildStarterPack(names.map((name, index) => ({ id: index + 1, name, images: [`https://example/${index}.png`], jutsu: ["A jutsu"] })), { api: "https://example.test", pages: 1, fetchedAt: "2026-09-03T00:00:00.000Z" });
  assert.equal(pack.manifest.id, "naruto-shinobi");
  assert.equal(pack.units.length, 12);
  assert.equal(pack.units[0].art_url, null);
  assert.match(pack.units[0].art.sha256, /^[0-9a-f]{64}$/);
  assert.equal(pack.provenance.records[0].sourceId, "1");
  assert.equal(pack.provenance.records[0].sourceImage, "https://example/0.png");
  assert.equal(pack.units[0].stats.hp > 0, true);
});

test("starter pack ships no remote runtime art; pins reproducible local assets", async () => {
  const { buildStarterPack, generateUnitArtSvg } = await import("./import-dattebayo.mjs");
  const names = ["Naruto Uzumaki", "Sasuke Uchiha", "Sakura Haruno", "Kakashi Hatake", "Shikamaru Nara", "Gaara", "Hinata Hyuga", "Rock Lee", "Itachi Uchiha", "Jiraiya", "Tsunade", "Might Guy"];
  const pack = buildStarterPack(names.map((name, index) => ({ id: index + 1, name, images: [`https://example/${index}.png`], jutsu: ["A jutsu"] })), { api: "https://example.test", pages: 1, fetchedAt: "2026-09-03T00:00:00.000Z" });
  for (const unit of pack.units) {
    assert.equal(unit.art_url ?? null, null);
    assert.match(unit.art.file, /^assets\/[a-z0-9-]+\.svg$/);
    assert.match(unit.art.sha256, /^[0-9a-f]{64}$/);
    assert.equal(unit.art.mime, "image/svg+xml");
    assert.equal(unit.art.width, unit.art.height);
    assert.ok(unit.art.width >= 256 && unit.art.width <= 1024);
    const svg = generateUnitArtSvg({ unitId: unit.id, name: unit.name, cost: unit.cost });
    assert.equal(typeof svg, "string");
  }
  assert.equal(pack.provenance.license, "UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED");
  assert.equal(pack.provenance.layer, "L1");
  assert.equal(pack.provenance.reviewStatus, "UNVERIFIED_THIRD_PARTY_REVIEW_REQUIRED");
  assert.equal(pack.provenance.assetPolicy, "local-reproducible-svg");
  assert.equal(pack.provenance.records.length, 12);
  assert.match(pack.provenance.records[0].pinnedArt.sha256, /^[0-9a-f]{64}$/);
  for (const record of pack.provenance.records) {
    for (const key of ["url", "snapshotDate", "version", "sha256", "hashScope", "transformation", "license", "responsible", "reviewStatus"]) assert.ok(record.source[key], `${record.unitId} source.${key}`);
    for (const key of ["snapshotDate", "version", "sha256", "hashScope", "transformation", "license", "responsible", "reviewStatus"]) assert.ok(record.pinnedArt[key], `${record.unitId} pinnedArt.${key}`);
  }
  // Source images stay in provenance as catalog refs, never as runtime deps.
  assert.equal(pack.provenance.records[0].sourceImage, "https://example/0.png");
});

test("generated unit art is deterministic, square and free of scripts/external refs", async () => {
  const { generateUnitArtSvg } = await import("./import-dattebayo.mjs");
  const first = generateUnitArtSvg({ unitId: "naruto-uzumaki", name: "Naruto Uzumaki", cost: 1 });
  const second = generateUnitArtSvg({ unitId: "naruto-uzumaki", name: "Naruto Uzumaki", cost: 1 });
  assert.equal(first, second);
  assert.match(first, /width="512" height="512"/);
  assert.doesNotMatch(first, /<script/i);
  assert.doesNotMatch(first, /\son\w+\s*=/i);
  assert.doesNotMatch(first, /javascript:|@import|href\s*=\s*"http|src\s*=\s*"http|url\(\s*["']?http/i);
});

test("writeStarterPack freezes asset bytes matching the pins", async () => {
  const { buildStarterPack, writeStarterPack } = await import("./import-dattebayo.mjs");
  const { createHash } = await import("node:crypto");
  const names = ["Naruto Uzumaki", "Sasuke Uchiha", "Sakura Haruno", "Kakashi Hatake", "Shikamaru Nara", "Gaara", "Hinata Hyuga", "Rock Lee", "Itachi Uchiha", "Jiraiya", "Tsunade", "Might Guy"];
  const pack = buildStarterPack(names.map((name, index) => ({ id: index + 1, name, images: [`https://example/${index}.png`], jutsu: ["A jutsu"] })), { api: "https://example.test", pages: 1, fetchedAt: "2026-09-03T00:00:00.000Z" });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-starter-pack-"));
  await writeStarterPack(pack, dir);
  for (const unit of pack.units) {
    const bytes = await fs.readFile(path.join(dir, unit.art.file));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), unit.art.sha256);
    assert.equal(bytes.byteLength, unit.art.bytes);
  }
});
test("fetchCollection paginates deterministically and buildCatalog sorts/deduplicates", async () => {
  const payloads = new Map([["1", { characters: [{ id: 2, name: "B" }, { id: 1, name: "A" }], currentPage: 1, pageSize: 2, total: 3 }], ["2", { characters: [{ id: 2, name: "B" }], currentPage: 2, pageSize: 2, total: 3 }]]);
  const result = await fetchCollection({ pageSize: 2, fetcher: async (url) => payloads.get(new URL(url).searchParams.get("page")) });
  const catalog = buildCatalog(result.records, { pages: result.pages });
  assert.equal(result.pages, 2);
  assert.deepEqual(catalog.records.map((record) => record.name), ["A", "B"]);
});

test("writeCatalog validates staged output before the atomic rename", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tft-catalog-"));
  const output = path.join(dir, "catalog.json");
  await writeCatalog(buildCatalog([{ id: 1, name: "A" }], { fetchedAt: "2026-09-07T00:00:00.000Z" }), output);
  assert.equal(JSON.parse(await fs.readFile(output, "utf8")).records[0].name, "A");
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.includes(".staging-")), []);
});
