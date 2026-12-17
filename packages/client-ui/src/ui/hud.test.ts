import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { displayedPhase, tacticalPhase } from "./hud.ts";

test("planning phase makes the next tactical decision explicit", () => {
  assert.deepEqual(tacticalPhase("shop"), {
    label: "Planejamento",
    state: "planning",
    nextAction: "Compre ou posicione uma unidade.",
  });
});

test("combat and match end stop presenting setup as the next action", () => {
  assert.deepEqual(tacticalPhase("combat"), {
    label: "Combate",
    state: "combat",
    nextAction: "Acompanhe o confronto no campo.",
  });
  assert.deepEqual(tacticalPhase("match_end"), {
    label: "Fim de partida",
    state: "result",
    nextAction: "Revise o resultado ou exporte o replay.",
  });
});

test("keeps combat visible while its presentation is still active", () => {
  assert.equal(displayedPhase("shop", true), "combat");
  assert.equal(displayedPhase("shop", false), "shop");
});

test("phase action rail prefers the contextual flow action", async () => {
  const module = await import("./hud.ts") as unknown as {
    resolveNextAction?: (phase: string, fallback: string, contextual?: string) => string;
  };
  assert.equal(
    module.resolveNextAction?.("shop", "Compre ou posicione uma unidade.", "Seu campo está pronto. Confirme quando estiver preparado."),
    "Seu campo está pronto. Confirme quando estiver preparado.",
  );
  assert.equal(
    module.resolveNextAction?.("shop", "Compre ou posicione uma unidade."),
    "Compre ou posicione uma unidade.",
  );
});

test("top bar renders one tactical action rail from the phase model", () => {
  const source = readFileSync(new URL("./hud.ts", import.meta.url), "utf8");
  assert.match(source, /"phase-action-rail"/);
  assert.match(source, /tacticalPhase\(snap\.phase\)/);
});

test("replay controls live behind a compact utility disclosure", () => {
  const source = readFileSync(new URL("./hud.ts", import.meta.url), "utf8");
  assert.match(source, /"replay-utilities"/);
  assert.match(source, /"Ferramentas da partida"/);
});

test("economy HUD uses the shared semantic icon inventory", () => {
  const source = readFileSync(new URL("./hud.ts", import.meta.url), "utf8");
  assert.match(source, /\["gold", "gold", "Ouro"/);
  assert.match(source, /\["hp", "health", "Vida"/);
  assert.match(source, /\["lvl", "shield", "Nível"/);
  assert.match(source, /glyph\.innerHTML = icon\(iconName\)/);
});

test("match exit keeps a touch-sized target and a visible keyboard focus ring", () => {
  const css = readFileSync(new URL("../styles/match-screen.css", import.meta.url), "utf8");
  assert.match(css, /\.match-exit\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
  assert.match(css, /\.match-exit:focus-visible/);
});
