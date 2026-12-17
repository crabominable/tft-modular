import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { shopDecisionState, xpProgress } from "./shop.ts";

test("an empty bench makes buying the primary shop decision", () => {
  assert.deepEqual(shopDecisionState({ phase: "shop", shopOpen: true, shopReady: false, presentationActive: false, commandPending: false, benchCount: 0, boardCount: 0 }), {
    state: "buy",
    message: "Compre uma unidade para começar a montar seu campo.",
    primaryAction: "Comprar unidade",
  });
});

test("a populated bench makes placement and round confirmation the next decision", () => {
  assert.deepEqual(shopDecisionState({ phase: "shop", shopOpen: true, shopReady: false, presentationActive: false, commandPending: false, benchCount: 1, boardCount: 0 }), {
    state: "place",
    message: "Posicione uma unidade ou confirme quando estiver pronto.",
    primaryAction: "Posicionar unidade",
  });
  assert.equal(shopDecisionState({ phase: "combat", shopOpen: false, shopReady: false, presentationActive: false, commandPending: false, benchCount: 1, boardCount: 0 }).state, "combat");
});

test("a populated board makes round confirmation the primary planning decision", () => {
  assert.deepEqual(shopDecisionState({ phase: "shop", shopOpen: true, shopReady: false, presentationActive: false, commandPending: false, benchCount: 0, boardCount: 1 }), {
    state: "ready",
    message: "Seu campo está pronto. Confirme quando estiver preparado.",
    primaryAction: "Confirmar rodada",
  });
});

test("a ready player waits for the rival instead of being told to follow combat", () => {
  assert.deepEqual(shopDecisionState({ phase: "shop", shopOpen: false, shopReady: true, presentationActive: false, commandPending: false, benchCount: 0, boardCount: 1 }), {
    state: "waiting",
    message: "Você confirmou. Aguardando o rival.",
    primaryAction: "Aguardando rival",
  });
});

test("a pending remote command gives a server wait state", () => {
  assert.deepEqual(shopDecisionState({ phase: "shop", shopOpen: true, shopReady: false, presentationActive: false, commandPending: true, benchCount: 0, boardCount: 0 }), {
    state: "waiting",
    message: "Aguardando a confirmação do servidor.",
    primaryAction: "Aguardando servidor",
  });
});

test("combat presentation remains distinct from a completed match result", () => {
  assert.deepEqual(shopDecisionState({ phase: "combat", shopOpen: false, shopReady: false, presentationActive: true, commandPending: false, benchCount: 0, boardCount: 1 }), {
    state: "combat",
    message: "Combate em andamento. Acompanhe a batalha.",
    primaryAction: "Acompanhar combate",
  });
  assert.deepEqual(shopDecisionState({ phase: "match_end", shopOpen: false, shopReady: false, presentationActive: false, commandPending: false, benchCount: 0, boardCount: 1 }), {
    state: "result",
    message: "Resultado disponível. Revise a partida.",
    primaryAction: "Ver resultado",
  });
});

test("XP progress uses cumulative level thresholds instead of modulo arithmetic", () => {
  assert.equal(xpProgress(1, 0), 0);
  assert.equal(xpProgress(1, 1), 50);
  assert.equal(xpProgress(2, 2), 0);
  assert.equal(xpProgress(2, 4), 50);
  assert.equal(xpProgress(8, 90), 50);
  assert.equal(xpProgress(9, 100), 100);
});

test("shop and ready actions keep 44px targets inside scrollable panels", () => {
  const css = readFileSync(new URL("../styles/match-screen.css", import.meta.url), "utf8");
  assert.match(css, /\.shop-controls \.btn-tft,[\s\S]*?\.shop-card \.buy,[\s\S]*?\.match-exit\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
  assert.match(css, /\.shop-row\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;/);
  assert.match(css, /\.shop-card:not\(\.empty\)\s*\{\s*flex:\s*0 0 clamp\(7rem, 12vw, 9rem\);/);
});
