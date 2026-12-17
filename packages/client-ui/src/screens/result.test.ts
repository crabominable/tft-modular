import test from "node:test";
import assert from "node:assert/strict";
import { renderResult, resultFromReplay, type ResultViewModel } from "./result.ts";

function fakeRoot(): { root: HTMLElement; getHtml: () => string } {
  let html = "";
  const root = {
    get innerHTML() { return html; },
    set innerHTML(value: string) { html = value; },
    querySelector: () => null,
  } as unknown as HTMLElement;
  return { root, getHtml: () => html };
}

test("result presents truthful winner, damage, survivors, traits, validation, and recovery actions", () => {
  const { root, getHtml } = fakeRoot();
  const result: ResultViewModel = {
    matchId: "match-1",
    replayId: "replay-1",
    outcome: "victory",
    winner: "Você",
    damage: 12,
    survivors: 3,
    traits: ["Folha 4", "Chakra 2"],
    replayValidated: true,
    packHash: "a".repeat(64),
  };
  renderResult(root, result, { onReview: () => undefined, onReplay: () => undefined, onBack: () => undefined });
  assert.match(getHtml(), /data-result-state="ready"/);
  assert.match(getHtml(), /data-outcome="victory"/);
  assert.match(getHtml(), /<h2>Vitória<\/h2>/);
  assert.match(getHtml(), /Você/);
  assert.match(getHtml(), /12/);
  assert.match(getHtml(), /3/);
  assert.match(getHtml(), /Folha 4/);
  assert.match(getHtml(), /Traços da sua equipe/);
  assert.match(getHtml(), /Replay validado/);
  assert.match(getHtml(), /Ver replay/);
  assert.match(getHtml(), /Jogar novamente/);
  assert.match(getHtml(), /Voltar/);
});

test("missing metrics remain honest and a defeat is the primary result", () => {
  const { root, getHtml } = fakeRoot();
  renderResult(root, {
    matchId: "match-2", replayId: "match-2", outcome: "defeat", winner: "Oponente venceu",
    damage: null, survivors: null, traits: [], replayValidated: false,
  }, { onReview: () => undefined, onReplay: () => undefined, onBack: () => undefined });
  assert.match(getHtml(), /<h2>Derrota<\/h2>/);
  assert.match(getHtml(), /data-missing="true"/);
  assert.match(getHtml(), /Não registrado/);
  assert.doesNotMatch(getHtml(), /Traits|round final/);
});

test("a replay payload alone does not mark an imported replay as validated", () => {
  const view = resultFromReplay({
    id: "import-1",
    name: "Replay importado",
    collectionId: "pack-a",
    collectionName: "Pack A",
    result: "unfinished",
    round: 0,
    duration: "arquivo",
    createdAt: "2026-09-27T00:00:00.000Z",
    hash: "a".repeat(64),
    packHash: "b".repeat(64),
    payload: "{\"schema_version\":1}",
  });
  assert.equal(view?.replayValidated, false);
  assert.equal(view?.outcome, "unfinished");
});
