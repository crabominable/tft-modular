import test from "node:test";
import assert from "node:assert/strict";
import { renderReplayDetail, resolveReplayDetail } from "./replay-detail.ts";
import type { ReplayRecord } from "../app/store.ts";

function fakeRoot(): { root: HTMLElement; getHtml: () => string } {
  let html = "";
  const root = {
    get innerHTML() { return html; },
    set innerHTML(value: string) { html = value; },
    querySelector: () => null,
  } as unknown as HTMLElement;
  return { root, getHtml: () => html };
}

const replay: ReplayRecord = {
  id: "replay/42",
  name: "Replay local",
  collectionId: "pack-a",
  collectionName: "Pack A",
  result: "victory",
  round: 4,
  duration: "02:10",
  createdAt: "2026-09-06",
  hash: "a".repeat(64),
  packHash: "b".repeat(64),
};

test("unknown replay renders a contextual 404 state", () => {
  const { root, getHtml } = fakeRoot();
  renderReplayDetail(root, undefined, { onReplay: () => undefined });
  assert.match(getHtml(), /data-replay-state="not-found"/);
  assert.match(getHtml(), /data-status-code="404"/);
  assert.match(getHtml(), /não existe no histórico local/i);
});

test("known replay links to match with the persisted replay ID", () => {
  const { root, getHtml } = fakeRoot();
  renderReplayDetail(root, replay, { onReplay: () => undefined });
  assert.match(getHtml(), /data-replay-state="ready"/);
  assert.match(getHtml(), /href="\/app\/match\/replay%2F42"/);
  assert.match(getHtml(), /data-replay-link/);
  assert.match(getHtml(), /Rodada final/);
  assert.doesNotMatch(getHtml(), /round final/);
  assert.match(getHtml(), /<details class="replay-verification">/);
  assert.match(getHtml(), /Dados verificáveis/);
  assert.match(getHtml(), /hash do resultado/i);
  assert.doesNotMatch(getHtml(), /<section class="detail-metrics"/);
});

test("local duration markers are shown as unrecorded, not as elapsed time", () => {
  const { root, getHtml } = fakeRoot();
  renderReplayDetail(root, { ...replay, duration: "local" }, { onReplay: () => undefined });
  assert.match(getHtml(), /Não registrada/);
  assert.doesNotMatch(getHtml(), />local<\/strong>/);
});

test("an imported payload remains unvalidated until deterministic reexecution succeeds", () => {
  const { root, getHtml } = fakeRoot();
  renderReplayDetail(root, { ...replay, payload: "{\"schema_version\":1}" }, { onReplay: () => undefined });
  assert.match(getHtml(), /data-replay-validated="false"/);
  assert.match(getHtml(), /ainda não passou pela validação/);
});

test("replay resolution keeps the requested payload and exact pack hash", () => {
  const packHash = "b".repeat(64);
  const payload = '{"schema_version":1,"mod_hash":"' + packHash + '"}';
  const resolved = resolveReplayDetail(replay.id, [{ ...replay, packHash, payload }], [{ id: "pack-a", name: "Pack A", version: "1.0.0", units: 1, traits: 1, hash: packHash, status: "ready" }]);
  assert.equal(resolved.status, "ready");
  if (resolved.status === "ready") {
    assert.equal(resolved.replay.id, replay.id);
    assert.equal(resolved.replay.payload, payload);
    assert.equal(resolved.packHash, packHash);
  }
});

test("missing or incompatible replays resolve to contextual recovery states", () => {
  const missing = resolveReplayDetail("unknown", [replay], []);
  assert.equal(missing.status, "not-found");
  const incompatible = resolveReplayDetail(replay.id, [replay], []);
  assert.equal(incompatible.status, "incompatible");
  const { root, getHtml } = fakeRoot();
  renderReplayDetail(root, incompatible, { onReplay: () => undefined });
  assert.match(getHtml(), /data-replay-state="incompatible"/);
  assert.match(getHtml(), /instalar|voltar/i);
});

test("bundled reference replay resolves when local collection state is empty", () => {
  const bundledReplay = { ...replay, packHash: "efebea0d281fa386e063fd62251290d5ea11d5d432222dd2b48bc3c5b09bb797", payload: '{"schema_version":1}' };
  const resolved = resolveReplayDetail(bundledReplay.id, [bundledReplay], []);
  assert.equal(resolved.status, "ready");
  if (resolved.status === "ready") assert.equal(resolved.collection.name, "Ember Frontier");
});
