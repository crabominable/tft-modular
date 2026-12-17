import test from "node:test";
import assert from "node:assert/strict";
import { APP_METADATA, canonicalPathFor, metadataForRoute } from "./meta.ts";
import type { Route } from "./router.ts";

test("metadata is local-first and does not introduce an external origin", () => {
  assert.equal(APP_METADATA.title, "ABU — Auto Battler Universe");
  assert.equal(APP_METADATA.canonicalPath, "/");
  assert.equal(APP_METADATA.ogImagePath, "/og-image.svg");
  assert.equal(APP_METADATA.description.includes("replays determinísticos"), true);
  assert.equal(canonicalPathFor("/play?match=1"), "/play");
  assert.equal(canonicalPathFor("https://example.invalid/remote"), "/");
  assert.equal(canonicalPathFor("//example.invalid/remote"), "/");
  assert.equal(canonicalPathFor("///example.invalid/remote"), "/");
  for (const value of Object.values(APP_METADATA)) {
    assert.equal(typeof value, "string");
    assert.equal(value.startsWith("http://") || value.startsWith("https://"), false);
  }
});

test("route metadata follows the canonical route without adopting external input", () => {
  const cases: Array<[Route, string, string]> = [
    [{ name: "public" }, "/", APP_METADATA.title],
    [{ name: "docs", slug: "getting-started" }, "/docs/getting-started", "Documentação"],
    [{ name: "home" }, "/app", "Client"],
    [{ name: "collection", id: "//external" }, "/app/collections/%2F%2Fexternal", "Coleção"],
  ];
  for (const [route, path, titlePart] of cases) {
    const metadata = metadataForRoute(route);
    assert.equal(metadata.canonicalPath, path);
    assert.equal(metadata.ogUrlPath, path);
    assert.match(metadata.title, new RegExp(titlePart, "i"));
    assert.equal(metadata.canonicalPath.startsWith("//"), false);
  }
});
