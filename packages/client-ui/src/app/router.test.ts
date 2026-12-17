import test from "node:test";
import assert from "node:assert/strict";
import { parseRoute, serializeRoute } from "./router.ts";

test("route foundation mappings", () => {
  assert.deepEqual(parseRoute("/app"), { name: "home" });
  assert.deepEqual(parseRoute("/app/collections/shinobi_leaf"), { name: "collection", id: "shinobi_leaf" });
  assert.deepEqual(parseRoute("/app/match/qa-42"), { name: "match", id: "qa-42" });
  assert.deepEqual(parseRoute("/docs/mod-schema"), { name: "docs", slug: "mod-schema" });
  assert.deepEqual(parseRoute("/docs/data-format"), { name: "docs", slug: "mod-schema" });
  assert.equal(serializeRoute(parseRoute("/docs/data-format")), "/docs/mod-schema");
  assert.equal(serializeRoute({ name: "workshop" }), "/app/workshop");
  assert.equal(serializeRoute({ name: "replay", id: "replay-1" }), "/app/replays/replay-1");
  assert.deepEqual(parseRoute("/app/result/match-1"), { name: "result", id: "match-1" });
  assert.equal(serializeRoute({ name: "result", id: "match-1" }), "/app/result/match-1");
});

test("unknown paths resolve to an explicit not-found route", () => {
  assert.deepEqual(parseRoute("/app/unknown-screen"), { name: "not-found", path: "/app/unknown-screen" });
  assert.deepEqual(parseRoute("/missing-page"), { name: "not-found", path: "/missing-page" });
  assert.deepEqual(parseRoute("/"), { name: "public" });
});

test("match checkpoint routes keep their stable id through reload navigation", () => {
  const route = parseRoute("/app/match/match-local-1");
  assert.deepEqual(route, { name: "match", id: "match-local-1" });
  assert.equal(serializeRoute(route), "/app/match/match-local-1");
});
