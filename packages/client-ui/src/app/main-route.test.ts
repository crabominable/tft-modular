import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../main.ts", import.meta.url), "utf8");

test("only match routes boot the rules engine", () => {
  assert.match(source, /function isEngineRoute\(route: Route\): boolean \{[\s\S]*return route\.name === "match";/);
  assert.doesNotMatch(source, /return route\.name === "play" \|\| route\.name === "lobby" \|\| route\.name === "match"/);
});

test("main exposes an explicit branch for a pending local server match", () => {
  assert.match(source, /bootServerMatch/);
  assert.match(source, /pendingLocalServerMatch/);
});
