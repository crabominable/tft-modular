import test from "node:test";
import assert from "node:assert/strict";
import { acknowledgesPendingRemoteCommand, extractRemoteCombatEvents, orientRemoteSnapshot, remoteCommand, remoteStatus, retryRemoteCommand } from "./remote-app.ts";
import type { MatchSnapshot } from "../types.ts";
import type { RemoteMatchTransport } from "../multiplayer/remote-transport.ts";
import type { LocalServerMessage } from "../multiplayer/local-client.ts";
import { readFileSync } from "node:fs";

function snapshot(): MatchSnapshot {
  return {
    phase: "shop",
    round: 1,
    players: [
      { player_id: 0, hp: 20, gold: 10, xp: 0, level: 1, shop_ready: false, shop: [], bench: [], board: [] },
      { player_id: 1, hp: 18, gold: 8, xp: 1, level: 1, shop_ready: false, shop: [], bench: [], board: [] },
    ],
    state_hash: "123",
    winner_player: null,
  };
}

test("remote perspective puts the connected seat first without changing seat ids", () => {
  const view = orientRemoteSnapshot(snapshot(), 1);
  assert.deepEqual(view.players.map((player) => player.player_id), [1, 0]);
  assert.equal(view.players[0]?.gold, 8);
  assert.equal(view.players[1]?.gold, 10);
});

test("remote UI commands use engine-compatible numeric ids and tuple cells", () => {
  assert.deepEqual(remoteCommand({ type: "buy_unit", shopIndex: 2 }), { type: "buy_unit", shop_index: 2 });
  assert.deepEqual(remoteCommand({ type: "sell_unit", instanceId: 42 }), { type: "sell_unit", unit_instance_id: 42 });
  assert.deepEqual(remoteCommand({ type: "place_unit", instanceId: 42, x: 3, y: 1 }), { type: "place_unit", unit_instance_id: 42, cell: [3, 1] });
  assert.deepEqual(remoteCommand({ type: "reroll" }), { type: "reroll" });
  assert.deepEqual(remoteCommand({ type: "buy_exp" }), { type: "buy_exp" });
  assert.deepEqual(remoteCommand({ type: "end_shop_phase" }), { type: "end_shop_phase" });
});

test("remote status maps authoritative match events to one accessible state contract", () => {
  assert.deepEqual(remoteStatus("connected", 8), { state: "synced", message: "Sincronizado \u00b7 sequ\u00eancia 8." });
  assert.deepEqual(remoteStatus("stale_sequence"), { state: "resyncing", message: "Recuperando a sincroniza\u00e7\u00e3o da arena\u2026" });
  assert.deepEqual(remoteStatus("connection_closed"), { state: "recoverable", message: "A conexão com a arena caiu. Reconecte para sincronizar a rodada e continuar." });
  assert.deepEqual(remoteStatus("match_ended"), { state: "terminal", message: "A partida foi encerrada pelo servidor autoritativo." });
});

test("remote command recovery resends the original idempotency key after a reconnect snapshot", () => {
  const sent: Array<{ matchId: string; command: unknown; sequence: number; commandId: string | undefined }> = [];
  const transport = {
    sendCommand(matchId: string, command: unknown, sequence: number, commandId?: string) {
      sent.push({ matchId, command, sequence, commandId });
      return commandId ?? "unexpected-new-command-id";
    },
  } as unknown as RemoteMatchTransport;

  const result = retryRemoteCommand(
    transport,
    "match-42",
    { command: { type: "buy_unit", shopIndex: 2 }, commandId: "public-original-command" },
    19,
  );

  assert.equal(result, "public-original-command");
  assert.deepEqual(sent, [{
    matchId: "match-42",
    command: { type: "buy_unit", shop_index: 2 },
    sequence: 19,
    commandId: "public-original-command",
  }]);
});

test("an old authoritative command result acknowledges its pending ID without replacing a newer view", () => {
  const pending = { command: { type: "reroll" } as const, commandId: "public-original-command" };
  const oldAccepted: LocalServerMessage = {
    type: "match_update",
    match_id: "match-42",
    server_seq: 11,
    accepted_command_id: "public-original-command",
    events: [],
    state_hash: "11",
    snapshot: {},
  };
  const otherCommand: LocalServerMessage = { ...oldAccepted, accepted_command_id: "other-command" };
  const currentSequence: LocalServerMessage = { ...oldAccepted, server_seq: 12 };

  assert.equal(acknowledgesPendingRemoteCommand(pending, 12, oldAccepted), true);
  assert.equal(acknowledgesPendingRemoteCommand(pending, 12, otherCommand), false);
  assert.equal(acknowledgesPendingRemoteCommand(pending, 12, currentSequence), false);
});

test("remote combat events unwrap authoritative domain events and ignore non-combat payloads", () => {
  const events = extractRemoteCombatEvents([
    { type: "phase_changed", phase: "combat" },
    {
      type: "combat_event",
      phase: "combat",
      event: {
        sequence: 2,
        tick: 80,
        source: 1,
        target: 16_777_218,
        effect_type: "DAMAGE",
        amount: 3,
        remaining_hp: 7,
        remaining_shield: 0,
      },
    },
    {
      type: "combat_event",
      phase: "combat",
      event: { sequence: 3, tick: 120, source: 1, target: 2, effect_type: "HEAL", amount: 2, remaining_hp: 9, remaining_shield: 0 },
    },
    { type: "combat_event", event: { sequence: 4, effect_type: "DAMAGE" } },
  ]);

  assert.equal(events.length, 2);
  assert.equal(events[0]?.effect_type, "DAMAGE");
  assert.equal(events[1]?.effect_type, "HEAL");
});

test("healthy multiplayer status is mounted inside the HUD instead of over the board", () => {
  const source = readFileSync(new URL("./remote-app.ts", import.meta.url), "utf8");
  assert.match(source, /this\.topEl\.append\(this\.statusEl\)/);
});

test("synced multiplayer status fits the compact header without clipping its text", () => {
  const styles = readFileSync(new URL("../styles/product-overrides.css", import.meta.url), "utf8");
  const rule = styles.match(/\.remote-match-outlet \.top-bar \.status-rail\[data-status-state="synced"\] \.status-rail-message\s*\{([^}]+)\}/)?.[1] ?? "";

  assert.match(rule, /max-width:\s*9rem/);
  assert.doesNotMatch(rule, /overflow:\s*hidden/);
  assert.doesNotMatch(rule, /text-overflow:\s*ellipsis/);
});
