import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLocalMatchId, renderLobby } from "./lobby.ts";

function fakeRoot(): { root: HTMLElement; getHtml: () => string } {
  let html = "";
  const ownerDocument = {
    createElement: () => ({
      value: "",
      append: () => undefined,
      appendChild: () => undefined,
      addEventListener: () => undefined,
      setAttribute: () => undefined,
    }),
  } as unknown as Document;
  const root = {
    ownerDocument,
    get innerHTML() { return html; },
    set innerHTML(value: string) { html = value; },
    querySelector: () => null,
  } as unknown as HTMLElement;
  return { root, getHtml: () => html };
}

test("lobby renders an explicit local draft without a room code", () => {
  const { root, getHtml } = fakeRoot();
  renderLobby(root, [], null, { onStart: () => undefined, onOpenWorkshop: () => undefined });
  assert.match(getHtml(), /data-lobby-state="local"/);
  assert.match(getHtml(), /Treino local/);
  assert.doesNotMatch(getHtml(), /SALA \/ LOCAL/);
  assert.match(getHtml(), /Seed determin/);
  assert.doesNotMatch(getHtml(), /LOCAL-7F2K|código da sala/i);
});

test("local lobby keeps the selected pack identity and all local participant inputs visible", () => {
  const { root, getHtml } = fakeRoot();
  const hash = "a".repeat(64);
  renderLobby(root, [{ id: "pack-a", name: "Pack A", version: "1.2.3", units: 4, traits: 2, hash, status: "ready" }], hash, {
    onStart: () => undefined,
    onOpenWorkshop: () => undefined,
  });
  assert.match(getHtml(), /Treino local/);
  assert.match(getHtml(), /Pack A/);
  assert.match(getHtml(), new RegExp(hash));
  assert.match(getHtml(), /Jogadores locais/);
  assert.match(getHtml(), /Bots/);
  assert.match(getHtml(), /Seed determin/);
  assert.doesNotMatch(getHtml(), /sala privada|jogadores online|compartilhe o código/i);
});

test("local lobby match IDs are URL-safe and derived from the selected seed", () => {
  assert.equal(createLocalMatchId("42", 1725628800000), "local-42-m0qqtzpc");
  assert.match(createLocalMatchId("seed with spaces", 1), /^local-seed-with-spaces-[a-z0-9]+$/);
});

test("server mode is opt-in and exposes a labeled local connection flow", () => {
  const { root, getHtml } = fakeRoot();
  const hash = "a".repeat(64);
  renderLobby(root, [{ id: "pack-a", name: "Pack A", version: "1.2.3", units: 4, traits: 2, hash, status: "ready" }], hash, {
    onStart: () => undefined,
    onOpenWorkshop: () => undefined,
    onCreateServerRoom: async () => ({ roomId: "room-1", playerId: 0, opponentId: "bob", status: "waiting", serverSeq: 0, modHash: hash }),
    onConnectServerRoom: async () => undefined,
    onLeaveServerRoom: () => undefined,
  });
  assert.match(getHtml(), /data-lobby-mode="local"/);
  assert.match(getHtml(), /data-lobby-mode="server"/);
  assert.match(getHtml(), /id="local-server-form" hidden/);
  assert.match(getHtml(), /for="lobby-server-url"/);
  assert.match(getHtml(), /for="lobby-server-identity"/);
  assert.match(getHtml(), /for="lobby-server-room"/);
  assert.match(getHtml(), /role="status" aria-live="polite"/);
});

test("server room actions are enabled for any installed pack when no restrictive serverCollectionHash is given", () => {
  const { root, getHtml } = fakeRoot();
  const hashCustom = "f".repeat(64);
  renderLobby(root, [{ id: "custom-pack", name: "Custom Pack", version: "2.0.0", units: 5, traits: 3, hash: hashCustom, status: "ready" }], hashCustom, {
    onStart: () => undefined,
    onOpenWorkshop: () => undefined,
    onCreateServerRoom: async () => ({ roomId: "room-1", playerId: 0, opponentId: "bob", status: "waiting", serverSeq: 0, modHash: hashCustom }),
    onConnectServerRoom: async () => undefined,
  });
  const html = getHtml();
  assert.match(html, /<button class="button button-primary" id="create-server-room" type="button">Criar sala e conectar<\/button>/);
  assert.match(html, /<button class="button button-quiet" id="connect-server-room" type="button">Conectar à sala<\/button>/);
  assert.doesNotMatch(html, /id="create-server-room" type="button" disabled/);
});

test("connected server rooms can open the authoritative match surface", () => {
  const source = getHtmlSource();
  assert.match(source, /onOpenServerMatch/);
  assert.match(source, /open-server-match/);
  assert.match(source, /resync_snapshot/);
  assert.match(source, /let negotiatedCollectionHash = ""/);
  assert.match(source, /collectionHash: negotiatedCollectionHash \|\| serverInput\.collectionHash/);
});

test("local lobby places the start decision before reproducibility metadata", () => {
  const { root, getHtml } = fakeRoot();
  const hash = "b".repeat(64);
  renderLobby(root, [{ id: "pack-b", name: "Pack B", version: "1.0.0", units: 3, traits: 2, hash, status: "ready" }], hash, {
    onStart: () => undefined,
    onOpenWorkshop: () => undefined,
  });
  const html = getHtml();
  assert.match(html, /class="lobby-primary-action"/);
  assert.match(html, /<details class="lobby-reproducibility">/);
  assert.ok(html.indexOf('class="lobby-primary-action"') < html.indexOf('class="lobby-reproducibility"'));
});

test("local lobby exposes the default start action before optional setup fields", () => {
  const { root, getHtml } = fakeRoot();
  const hash = "c".repeat(64);
  renderLobby(root, [{ id: "pack-c", name: "Pack C", version: "1.0.0", units: 3, traits: 2, hash, status: "ready" }], hash, {
    onStart: () => undefined, onOpenWorkshop: () => undefined,
  });
  const html = getHtml();
  assert.ok(html.indexOf('class="lobby-primary-action"') < html.indexOf('for="lobby-mode"'));
});

function getHtmlSource(): string {
  return readFileSync(new URL("./lobby.ts", import.meta.url), "utf8");
}
