import assert from "node:assert/strict";
import test from "node:test";
import { benchCapacityLabel, boardCapacityLabel, boardDecisionState } from "./board.ts";
import { readFileSync } from "node:fs";

test("selected bench unit makes empty planning cells legal targets", () => {
  assert.deepEqual(boardDecisionState({ phase: "shop", selected: "bench", boardCount: 0, level: 1, occupied: false }), {
    selected: false,
    legalTarget: true,
    label: "Colocar unidade",
  });
});

test("combat and a full board never advertise placement targets", () => {
  assert.equal(boardDecisionState({ phase: "combat", selected: "bench", boardCount: 0, level: 1, occupied: false }).legalTarget, false);
  assert.equal(boardDecisionState({ phase: "shop", selected: "bench", boardCount: 1, level: 1, occupied: false }).legalTarget, false);
});

test("visible capacity labels use current board and reserve counts", () => {
  assert.equal(boardCapacityLabel(3, 5), "Seu campo 3/5");
  assert.equal(benchCapacityLabel(7), "Reservas 7/9");
});

test("selecting a reserve focuses its control so sale is reachable without hover", () => {
  const source = readFileSync(new URL("./board.ts", import.meta.url), "utf8");
  assert.match(source, /button\.focus\(\{\s*preventScroll:\s*true\s*\}\)/);
  assert.match(source, /data-focus-key.*sell:/);
});

test("empty tactical sockets do not render administrative placeholder copy", () => {
  const source = readFileSync(new URL("./board.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /"bench-slot empty", "—"/);
  assert.match(source, /"hex-socket"/);
});

test("board and reserve controls keep 44px targets with visible keyboard focus", () => {
  const css = readFileSync(new URL("../styles/match-screen.css", import.meta.url), "utf8");
  assert.match(css, /\.hex-cell > \.hex-select,[\s\S]*?\.match-exit\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
  assert.match(css, /\.bench-row\s*\{[^}]*grid-template-columns:\s*repeat\(9,\s*minmax\(44px,\s*1fr\)\)[^}]*overflow-x:\s*auto/s);
  assert.match(css, /:focus-visible[\s\S]*?outline:\s*3px solid var\(--border-focus\)/);
});
