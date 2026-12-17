import assert from "node:assert/strict";
import test from "node:test";
import { statusRailModel } from "./status-rail.ts";

test("status rail model exposes a polite recovery state", () => {
  const rail = statusRailModel({
    state: "recoverable",
    message: "A conexão foi perdida.",
    action: { label: "Re-sincronizar", onAction: () => undefined },
  });

  assert.equal(rail.live, "polite");
  assert.equal(rail.state, "recoverable");
  assert.equal(rail.message, "A conexão foi perdida.");
  assert.equal(rail.actionLabel, "Re-sincronizar");
});

test("terminal status is announced assertively", () => {
  const rail = statusRailModel({ state: "terminal", message: "A partida foi encerrada." });

  assert.equal(rail.live, "assertive");
  assert.equal(rail.actionLabel, null);
});
