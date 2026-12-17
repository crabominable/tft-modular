import test from "node:test";
import assert from "node:assert/strict";
import { importPhaseForError } from "./advanced.ts";

test("import failures retain actionable incompatible and cache-miss states", () => {
  assert.equal(importPhaseForError(new Error("IncompatibleApiVersion: 9.0.0")), "incompatible");
  assert.equal(importPhaseForError(new Error("CacheMiss: mod:abc")), "cache-miss");
  assert.equal(importPhaseForError(new Error("PackFetchFailed: timeout")), "error");
});
