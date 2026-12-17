import test from "node:test";
import assert from "node:assert/strict";
import { replayResultLabel } from "./client-home.ts";

test("replay result enums use concise pt-BR product labels", () => {
  assert.equal(replayResultLabel("victory"), "Vitória");
  assert.equal(replayResultLabel("defeat"), "Derrota");
  assert.equal(replayResultLabel("draw"), "Empate");
  assert.equal(replayResultLabel("unfinished"), "Em andamento");
});

test("unknown replay results never leak enum values into the UI", () => {
  assert.equal(replayResultLabel("new_engine_state"), "Resultado indisponível");
});
