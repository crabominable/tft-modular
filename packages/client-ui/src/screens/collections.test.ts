import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  filterCollections,
  toggleFavorite,
  collectionShareUrl,
  nextCommunityState,
} from "./collections.ts";
import { bundleToCollectionRecord } from "../modLoad.ts";
import {
  defaultAppState,
  loadAppState,
  saveAppState,
  selectCollection,
  toggleCollectionFavorite,
  upsertCollection,
  type CollectionRecord,
} from "../app/persistence.ts";

function record(overrides: Partial<CollectionRecord> = {}): CollectionRecord {
  return {
    modHash: "hash-a",
    name: "Shinobi Leaf",
    version: "1.0.0",
    source: "builtin",
    unitCount: 12,
    traitCount: 4,
    favorite: false,
    installedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

const library: CollectionRecord[] = [
  record(),
  record({ modHash: "hash-b", name: "Shadow Arena", unitCount: 8, traitCount: 3, favorite: true }),
];

test("search filtering matches names case-insensitively", () => {
  assert.equal(filterCollections(library, "").length, 2);
  assert.equal(filterCollections(library, "shinobi").length, 1);
  assert.equal(filterCollections(library, "SHADOW").length, 1);
  assert.equal(filterCollections(library, "arena")[0]?.modHash, "hash-b");
});

test("search filtering returns an empty list when nothing matches", () => {
  assert.deepEqual(filterCollections(library, "nope"), []);
});

test("favorite toggling flips the flag without mutating the input", () => {
  const next = toggleFavorite(library, "hash-a");
  assert.equal(next[0]?.favorite, true);
  assert.equal(library[0]?.favorite, false);
  assert.equal(toggleFavorite(next, "hash-a")[0]?.favorite, false);
});

test("favorite toggling leaves unknown hashes untouched", () => {
  assert.deepEqual(toggleFavorite(library, "missing"), library);
});

test("successful import creates a record from a validated bundle", () => {
  const created = bundleToCollectionRecord(
    {
      manifest: { id: "shadow", name: "Shadow Arena", version: "2.0.0", api_version: "1.0.0" },
      units: [{ id: "u1", name: "U1", cost: 1, traits: [], stats: {} }],
      traits: [{ id: "t1", name: "T1", breakpoints: [] }],
      abilities: [],
      modHash: "hash-b",
    },
    "file",
  );
  assert.equal(created.modHash, "hash-b");
  assert.equal(created.name, "Shadow Arena");
  assert.equal(created.version, "2.0.0");
  assert.equal(created.source, "file");
  assert.equal(created.unitCount, 1);
  assert.equal(created.traitCount, 1);
  assert.equal(created.favorite, false);
});

test("invalid packs are rejected before a record is created", () => {
  assert.throws(
    () =>
      bundleToCollectionRecord(
        { manifest: { id: "", name: "", version: "" }, units: [], traits: [], abilities: [] },
        "url",
      ),
    /InvalidPack/,
  );
});

test("persistence upserts, selects and toggles collections immutably", () => {
  const state = defaultAppState();
  const withOne = upsertCollection(state, record());
  assert.equal(state.collections.length, 0);
  assert.equal(withOne.collections.length, 1);
  const replaced = upsertCollection(withOne, record({ version: "1.1.0" }));
  assert.equal(replaced.collections.length, 1);
  assert.equal(replaced.collections[0]?.version, "1.1.0");

  const favored = toggleCollectionFavorite(replaced, "hash-a");
  assert.equal(favored.collections[0]?.favorite, true);

  const selected = selectCollection(favored, "hash-a");
  assert.equal(selected.selectedCollectionHash, "hash-a");
  assert.equal(selectCollection(favored, "unknown")?.selectedCollectionHash, null);

  const storage = new Map<string, string>();
  const like = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  saveAppState(selected, like);
  assert.equal(loadAppState(like).selectedCollectionHash, "hash-a");
});

test("collections screen keeps untrusted pack data textual and importable", () => {
  const source = readFileSync(new URL("./collections.ts", import.meta.url), "utf8");
  assert.match(source, /PackSpine/);
  assert.match(source, /pack-file/);
  assert.match(source, /pack-url/);
  assert.match(source, /createElement\("details"\)/);
  assert.match(source, /"role", "status"/);
  assert.match(source, /Tentar novamente/);
  assert.match(source, /onImport/);
  assert.match(source, /onOpen/);
  assert.match(source, /onFavorite/);
  assert.match(source, /onShare/);
  assert.match(source, /onReport/);
  assert.match(source, /Origem e direitos/);
  assert.match(source, /collection-report-reason/);
  assert.doesNotMatch(source, /\.innerHTML\s*=/);
  assert.match(source, /aria-pressed/);
  assert.match(source, /Buscar cole/);
});

test("selected collection navigates to the detail route", () => {
  const shell = readFileSync(new URL("../app/shell.ts", import.meta.url), "utf8");
  assert.match(shell, /renderCollectionDetail|renderCollections/);
  assert.match(shell, /name: "collection"/);
});

test("favorite control keeps its accessible name synchronized with pressed state", () => {
  const source = readFileSync(new URL("./collections.ts", import.meta.url), "utf8");
  assert.match(source, /favorite\.setAttribute\("aria-label",\s*next\s*\?/);
  assert.match(source, /favorite\.setAttribute\("aria-pressed",\s*next\s*\?/);
});

test("community share and report states are explicit and deterministic", () => {
  assert.equal(collectionShareUrl("a".repeat(64)), "/app/collections/" + "a".repeat(64));
  assert.equal(nextCommunityState("idle", "share"), "shared");
  assert.equal(nextCommunityState("idle", "report"), "reporting");
  assert.equal(nextCommunityState("reporting", "submit-report"), "reported");
  assert.equal(nextCommunityState("shared", "report"), "reporting");
});
