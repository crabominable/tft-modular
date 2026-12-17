import { parseMatchSnapshot, SnapshotContractError } from "../bridge.ts";
import { LocalMultiplayerError, type LocalCommand, type LocalServerMessage } from "../multiplayer/local-client.ts";
import type { CombatEvent, MatchSnapshot, PluginBundle } from "../types.ts";
import type { RemoteMatchTransport } from "../multiplayer/remote-transport.ts";
import { append, makeElement } from "./dom.ts";
import { renderArena } from "./board.ts";
import { renderFoes, renderTopBar, renderTraits } from "./hud.ts";
import { renderShopDock } from "./shop.ts";
import { deriveGameState } from "./onboarding.ts";
import { renderStatusRail, type StatusRailInput, type StatusRailState } from "./status-rail.ts";
import { combatEventsFingerprint, createCombatPresenter, type CombatPresentation, type CombatPresenter } from "./combat-events.ts";
import { ScopedAssetResolver, type PinnedUnitArt, type PinnedUnitSprite } from "./assets.ts";
import { resolveUnitSpriteUrl } from "./sprite-resolver.ts";

export type RemoteUiCommand =
  | { type: "buy_unit"; shopIndex: number }
  | { type: "sell_unit"; instanceId: number }
  | { type: "reroll" }
  | { type: "buy_exp" }
  | { type: "end_shop_phase" }
  | { type: "place_unit"; instanceId: number; x: number; y: number };

export type PendingRemoteCommand = { command: RemoteUiCommand; commandId: string };

export function retryRemoteCommand(
  client: RemoteMatchTransport,
  matchId: string,
  pending: PendingRemoteCommand,
  expectedServerSeq: number,
): string {
  return client.sendCommand(matchId, remoteCommand(pending.command), expectedServerSeq, pending.commandId);
}

export function acknowledgesPendingRemoteCommand(
  pending: PendingRemoteCommand | null,
  currentServerSeq: number,
  message: LocalServerMessage,
): boolean {
  return message.type === "match_update"
    && message.server_seq < currentServerSeq
    && pending?.commandId === message.accepted_command_id;
}

export type RemoteStatusEvent = "connected" | "connection_closed" | "command_pending" | "identity_accepted" | "match_ended" | "stale_sequence";

export function remoteStatus(event: RemoteStatusEvent, value?: number): Pick<StatusRailInput, "state" | "message"> {
  switch (event) {
    case "connected": return { state: "synced", message: `Sincronizado · sequência ${value ?? 0}.` };
    case "connection_closed": return { state: "recoverable", message: "A conexão com a arena caiu. Reconecte para sincronizar a rodada e continuar." };
    case "command_pending": return { state: "pending", message: "Enviando comando ao servidor…" };
    case "identity_accepted": return { state: "connecting", message: `Identidade aceita como jogador ${(value ?? 0) + 1}. Sincronizando…` };
    case "match_ended": return { state: "terminal", message: "A partida foi encerrada pelo servidor autoritativo." };
    case "stale_sequence": return { state: "resyncing", message: "Recuperando a sincronização da arena…" };
  }
}

/** Put the connected seat first while retaining engine seat ids for commands and results. */
export function orientRemoteSnapshot(snapshot: MatchSnapshot, playerId: number, showLastCombat = false): MatchSnapshot {
  const local = snapshot.players.find((player) => player.player_id === playerId);
  const lastPairing = showLastCombat
    ? snapshot.last_combat_result?.pairings?.find((pairing) => pairing.player_a === playerId || pairing.player_b === playerId)
    : undefined;
  const scheduledPairing = snapshot.scheduled_pairings?.find(([playerA, playerB]) => playerA === playerId || playerB === playerId);
  const opponentId = lastPairing
    ? lastPairing.player_a === playerId ? lastPairing.player_b : lastPairing.player_a
    : scheduledPairing
      ? scheduledPairing[0] === playerId ? scheduledPairing[1] : scheduledPairing[0]
      : undefined;
  const opponent = opponentId === undefined
    ? snapshot.players.find((player) => player.player_id !== playerId)
    : snapshot.players.find((player) => player.player_id === opponentId);
  const remaining = snapshot.players.filter((player) => player.player_id !== playerId && player.player_id !== opponent?.player_id);
  return { ...snapshot, players: [local, opponent, ...remaining].filter((player): player is MatchSnapshot["players"][number] => player !== undefined) };
}

/** Select one public pairing for the arena while keeping the full roster visible to spectators. */
export function orientSpectatorSnapshot(snapshot: MatchSnapshot, showLastCombat = false): MatchSnapshot {
  const finalPair = showLastCombat || snapshot.phase === "match_end"
    ? snapshot.last_combat_result?.pairings?.[0]
    : undefined;
  const scheduledPair = snapshot.scheduled_pairings?.[0];
  const firstId = finalPair?.player_a ?? scheduledPair?.[0] ?? snapshot.players[0]?.player_id;
  const secondId = finalPair?.player_b ?? scheduledPair?.[1] ?? snapshot.players.find((player) => player.player_id !== firstId)?.player_id;
  const first = snapshot.players.find((player) => player.player_id === firstId);
  const second = snapshot.players.find((player) => player.player_id === secondId);
  const remaining = snapshot.players.filter((player) => player !== first && player !== second);
  return { ...snapshot, players: [first, second, ...remaining].filter((player): player is MatchSnapshot["players"][number] => player !== undefined) };
}

/** Translate UI-friendly names into the exact engine-core JSON command shape. */
export function remoteCommand(command: RemoteUiCommand): LocalCommand {
  switch (command.type) {
    case "buy_unit": return { type: "buy_unit", shop_index: command.shopIndex };
    case "sell_unit": return { type: "sell_unit", unit_instance_id: command.instanceId };
    case "place_unit": return { type: "place_unit", unit_instance_id: command.instanceId, cell: [command.x, command.y] };
    case "reroll": return { type: "reroll" };
    case "buy_exp": return { type: "buy_exp" };
    case "end_shop_phase": return { type: "end_shop_phase" };
  }
}

function snapshotFromUnknown(value: unknown): MatchSnapshot {
  try { return parseMatchSnapshot(JSON.stringify(value)); }
  catch (error) {
    if (error instanceof SnapshotContractError) throw new Error(`Estado remoto inválido: ${error.message}`);
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRemoteCombatEvent(value: unknown): value is CombatEvent {
  if (!isRecord(value) || typeof value.effect_type !== "string" || value.effect_type.length === 0) return false;
  return ["sequence", "tick", "source", "target", "amount", "remaining_hp", "remaining_shield"]
    .every((field) => Number.isSafeInteger(value[field]));
}

/** Unwrap the server's domain Event envelope without trusting arbitrary payloads. */
export function extractRemoteCombatEvents(events: unknown[]): CombatEvent[] {
  const result: CombatEvent[] = [];
  for (const candidate of events) {
    const record = isRecord(candidate) ? candidate : null;
    const payload = record?.type === "combat_event" ? record.event : candidate;
    if (isRemoteCombatEvent(payload)) result.push({ ...payload });
  }
  return result;
}

function firstEmptyCell(snapshot: MatchSnapshot): [number, number] | null {
  const board = snapshot.players[0]?.board ?? [];
  for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) {
    if (!board.some((entry) => entry.cell[0] === x && entry.cell[1] === y)) return [x, y];
  }
  return null;
}

/** Snapshot-driven match surface for authoritative servers; it never executes commands locally. */
export class RemoteApp {
  private readonly root: HTMLElement;
  private client: RemoteMatchTransport;
  private readonly roomId: string;
  private readonly bundle: PluginBundle;
  private readonly assetResolver: ScopedAssetResolver | null;
  private readonly onExit?: () => void;
  private readonly onMatchEnded?: () => Promise<void>;
  private readonly viewOnly: boolean;
  private readonly topEl: HTMLElement;
  private readonly traitsEl: HTMLElement;
  private readonly arenaEl: HTMLElement;
  private readonly foesEl: HTMLElement;
  private readonly shopEl: HTMLElement;
  private statusEl: HTMLElement;
  private unsubscribe: () => void = () => undefined;
  private playerId: number;
  private serverSeq: number;
  private snapshotValue: MatchSnapshot | null;
  private selectedInstanceId: number | null = null;
  private commandPending = false;
  private pendingCommand: PendingRemoteCommand | null = null;
  private status = "Conectando à arena…";
  private combatPresenter: (CombatPresenter & { skipToResult(): void }) | null = null;
  private combatPresentation: CombatPresentation | null = null;
  private combatEventsKey: string | null = null;
  private combatResultReady = false;
  private combatSpeed: 0.5 | 1 | 2 | 4 = 1;
  private readonly combatUnitLabels = new Map<number, string>();
  private disposed = false;
  private matchEndHandled = false;
  private connectionClosed = false;
  private reconnectPending = false;
  private readonly onReconnect?: () => Promise<RemoteMatchTransport>;

  constructor(root: HTMLElement, client: RemoteMatchTransport, roomId: string, bundle: PluginBundle, onExit?: () => void, assetFiles?: Map<string, Uint8Array>, viewOnly = false, onMatchEnded?: () => Promise<void>, onReconnect?: () => Promise<RemoteMatchTransport>) {
    this.root = root;
    this.client = client;
    this.roomId = roomId;
    this.bundle = bundle;
    this.viewOnly = viewOnly || client.isSpectator?.() === true;
    const metadata = new Map<string, PinnedUnitArt>();
    const spriteMetadata = new Map<string, PinnedUnitSprite>();
    for (const unit of bundle.units) if (unit.art) metadata.set(unit.id, unit.art);
    for (const unit of bundle.units) if (unit.sprite) spriteMetadata.set(unit.id, unit.sprite);
    this.assetResolver = assetFiles && (metadata.size > 0 || spriteMetadata.size > 0)
      ? new ScopedAssetResolver(assetFiles, metadata, spriteMetadata)
      : null;
    this.onExit = onExit;
    this.onMatchEnded = onMatchEnded;
    this.onReconnect = onReconnect;
    this.playerId = this.viewOnly ? -1 : client.playerId() ?? 0;
    this.serverSeq = client.serverSeq();
    this.snapshotValue = client.latestSnapshot() == null ? null : snapshotFromUnknown(client.latestSnapshot());
    if (this.snapshotValue) this.status = remoteStatus("connected", this.serverSeq).message;
    this.topEl = makeElement(root.ownerDocument, "header", "top-bar");
    this.traitsEl = makeElement(root.ownerDocument, "aside", "traits-panel tactical-panel");
    this.arenaEl = makeElement(root.ownerDocument, "section", "arena");
    this.foesEl = makeElement(root.ownerDocument, "aside", "foes-panel tactical-panel");
    this.shopEl = makeElement(root.ownerDocument, "footer", "shop-dock tactical-panel");
    this.statusEl = renderStatusRail(root.ownerDocument, { state: this.snapshotValue ? "synced" : "connecting", message: this.status });
    this.unsubscribe = this.subscribeTo(client);
    root.hidden = false;
    root.dataset.gameState = "boot";
    this.render();
  }

  dispose(): void {
    this.disposed = true;
    this.combatPresenter?.dispose();
    this.combatPresenter = null;
    this.assetResolver?.dispose();
    this.unsubscribe();
  }

  private setStatus(message: string, state: StatusRailState = "connecting", action?: StatusRailInput["action"]): void {
    this.status = message;
    const resolvedAction = action ?? (state === "recoverable" || state === "terminal"
      ? { label: "Voltar ao lobby", onAction: () => this.onExit?.() }
      : undefined);
    const next = renderStatusRail(this.root.ownerDocument, { state, message, action: resolvedAction });
    this.statusEl.replaceWith(next);
    this.statusEl = next;
  }

  private subscribeTo(client: RemoteMatchTransport): () => void {
    return client.subscribe({
      onMessage: (message) => { if (this.client === client) this.receive(message); },
      onError: (error) => {
        if (this.client !== client) return;
        this.commandPending = false;
        this.setStatus(`Falha na conexão da arena: ${error.message}`, "error");
      },
      onClose: () => {
        if (this.disposed || this.client !== client) return;
        this.connectionClosed = true;
        this.commandPending = false;
        const status = remoteStatus("connection_closed");
        this.setStatus(status.message, status.state, this.reconnectAction());
        this.render();
      },
    });
  }

  private reconnectAction(): StatusRailInput["action"] {
    if (!this.onReconnect) return undefined;
    return { label: "Reconectar", onAction: () => { void this.reconnect(); } };
  }

  private async reconnect(): Promise<void> {
    if (!this.onReconnect || this.reconnectPending || !this.connectionClosed || this.disposed) return;
    this.reconnectPending = true;
    this.setStatus("Reconectando ao portal e sincronizando a arena…", "connecting");
    try {
      const nextClient = await this.onReconnect();
      if (this.disposed) {
        nextClient.close();
        return;
      }
      const nextSpectator = nextClient.isSpectator?.();
      if (nextSpectator !== undefined && nextSpectator !== this.viewOnly) {
        nextClient.close();
        throw new Error("O servidor retornou um papel diferente do usado nesta arena.");
      }
      const nextPlayerId = nextClient.playerId();
      if (!this.viewOnly && nextPlayerId !== null && this.playerId >= 0 && nextPlayerId !== this.playerId) {
        nextClient.close();
        throw new Error("A reconexão retornou outro assento de jogador.");
      }
      this.unsubscribe();
      this.client = nextClient;
      this.connectionClosed = false;
      this.serverSeq = Math.max(this.serverSeq, nextClient.serverSeq());
      if (!this.viewOnly && nextPlayerId !== null) this.playerId = nextPlayerId;
      this.unsubscribe = this.subscribeTo(nextClient);
      this.render();
    } catch (error) {
      if (this.disposed) return;
      if (!this.viewOnly && error instanceof LocalMultiplayerError && error.status === 409) {
        this.handleMatchEnd();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.connectionClosed = true;
      this.setStatus(`Não foi possível reconectar: ${message}`, "recoverable", this.reconnectAction());
      this.render();
    } finally {
      this.reconnectPending = false;
    }
  }

  private handleMatchEnd(): void {
    if (this.viewOnly || this.matchEndHandled || !this.onMatchEnded) return;
    this.matchEndHandled = true;
    this.setStatus("Partida concluída · verificando assinatura e replay…", "connecting");
    void this.onMatchEnded().catch((error: unknown) => {
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(`Resultado não validado: ${message}`, "recoverable");
    });
  }

  private receive(message: LocalServerMessage): void {
    if (message.type === "hello_accepted") {
      if (!this.viewOnly) this.playerId = message.player_id;
      this.serverSeq = message.server_seq;
      if (!this.viewOnly) {
        const status = remoteStatus("identity_accepted", message.player_id);
        this.setStatus(status.message, status.state);
      }
    } else if (message.type === "resync_snapshot" || message.type === "match_update") {
      try {
        // Broadcast and direct resync frames share one socket but are produced
        // by independent server tasks. An older frame must not rewind the UI
        // after a newer authoritative snapshot has already been rendered.
        if (message.server_seq < this.serverSeq) {
          if (acknowledgesPendingRemoteCommand(this.pendingCommand, this.serverSeq, message)) {
            this.pendingCommand = null;
            this.commandPending = false;
            const status = remoteStatus("connected", this.serverSeq);
            this.setStatus(status.message, status.state);
            this.render();
          }
          return;
        }
        const nextSnapshot = snapshotFromUnknown(message.snapshot);
        const retryCommand = message.type === "resync_snapshot" ? this.pendingCommand : null;
        const acceptedOwnCommand = message.type === "match_update"
          && this.pendingCommand?.commandId === message.accepted_command_id;
        const events = message.type === "match_update"
          ? extractRemoteCombatEvents(message.events)
          : extractRemoteCombatEvents(nextSnapshot.combat_events ?? []);
        if (events.length > 0) {
          this.combatPresentation = {
            preCombatSnapshot: this.snapshotValue ?? nextSnapshot,
            events,
            finalSnapshot: nextSnapshot,
          };
          this.combatEventsKey = null;
          this.combatResultReady = false;
        }
        this.snapshotValue = nextSnapshot;
        this.serverSeq = message.server_seq;
        if (message.type === "resync_snapshot" && !retryCommand) this.pendingCommand = null;
        if (acceptedOwnCommand) this.pendingCommand = null;
        if (!this.pendingCommand) this.commandPending = false;
        const status = remoteStatus("connected", this.serverSeq);
        this.setStatus(status.message, status.state);
        this.render();
        if (retryCommand) this.send(retryCommand.command, retryCommand.commandId);
      } catch (error) {
        this.commandPending = false;
        this.setStatus(error instanceof Error ? error.message : String(error), "error");
      }
    } else if (message.type === "match_ended") {
      this.serverSeq = message.server_seq;
      this.commandPending = false;
      this.pendingCommand = null;
      const status = remoteStatus("match_ended");
      this.setStatus(status.message, status.state);
      this.handleMatchEnd();
    } else if (message.type === "error") {
      this.commandPending = false;
      if (message.code === "stale_sequence") {
        const status = remoteStatus("stale_sequence");
        this.setStatus(status.message, status.state);
        // Force a response even if this client already observed the newer broadcast.
        // The pending command is retried only after that authoritative snapshot.
        try { this.client.resync(this.roomId, Math.max(0, this.serverSeq - 1)); } catch { /* connection status remains visible */ }
      } else {
        this.pendingCommand = null;
        this.setStatus(message.message, message.retryable ? "recoverable" : "error");
      }
    }
  }

  private send(command: RemoteUiCommand, stableCommandId?: string): void {
    if (this.viewOnly || this.commandPending || !this.snapshotValue || this.connectionClosed) return;
    try {
      this.commandPending = true;
      const status = remoteStatus("command_pending");
      this.setStatus(status.message, status.state);
      const commandId = stableCommandId
        ? retryRemoteCommand(this.client, this.roomId, { command, commandId: stableCommandId }, this.serverSeq)
        : this.client.sendCommand(this.roomId, remoteCommand(command), this.serverSeq);
      this.pendingCommand = { command, commandId };
      this.render();
    } catch (error) {
      this.commandPending = false;
      if (stableCommandId) this.pendingCommand = { command, commandId: stableCommandId };
      this.setStatus(error instanceof Error ? error.message : String(error), "error");
      this.render();
    }
  }

  private view(): MatchSnapshot | null {
    if (!this.snapshotValue) return null;
    const showingCombat = this.isCombatPresentationActive(this.snapshotValue);
    return this.viewOnly
      ? orientSpectatorSnapshot(this.snapshotValue, showingCombat)
      : orientRemoteSnapshot(this.snapshotValue, this.playerId, showingCombat);
  }

  private isCombatPresentationActive(snapshot: MatchSnapshot): boolean {
    return this.combatPresentation != null
      && String(this.combatPresentation.finalSnapshot.state_hash) === String(snapshot.state_hash)
      && !this.combatResultReady;
  }

  private updateCombatUnitLabels(snapshot: MatchSnapshot): void {
    this.combatUnitLabels.clear();
    const names = new Map(this.bundle.units.map((unit) => [unit.id, unit.name]));
    for (const player of snapshot.players) {
      for (const unit of player.board) {
        const name = names.get(unit.def_id) ?? unit.def_id;
        const combatId = player.player_id * 0x1000000 + unit.instance_id;
        this.combatUnitLabels.set(unit.instance_id, name);
        this.combatUnitLabels.set(combatId, player.player_id === this.playerId ? name : `Rival · ${name}`);
      }
    }
  }

  private prefersReducedMotion(): boolean {
    return this.root.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  }

  private syncCombatPresentation(snapshot: MatchSnapshot): void {
    const presentation = this.combatPresentation;
    if (!presentation || !this.isCombatPresentationActive(snapshot)) return;
    const host = this.arenaEl.querySelector<HTMLElement>("[data-combat-host]");
    if (!host) return;
    if (!this.combatPresenter) {
      this.combatPresenter = createCombatPresenter(host, {
        resolveUnitLabel: (id) => this.combatUnitLabels.get(id) ?? `Unidade #${id}`,
        onSpeed: (speed) => {
          if (speed === 0.5 || speed === 1 || speed === 2 || speed === 4) this.combatSpeed = speed;
        },
        onComplete: (completed) => {
          if (completed === this.combatPresentation && !this.combatResultReady) {
            this.combatResultReady = true;
            this.render();
          }
        },
      });
    }
    const key = `${snapshot.round}:${snapshot.phase}:${String(snapshot.state_hash)}:${combatEventsFingerprint(presentation.events)}`;
    if (key === this.combatEventsKey) return;
    this.combatEventsKey = key;
    this.combatPresenter.start(presentation, { reducedMotion: this.prefersReducedMotion(), speed: this.combatSpeed });
  }

  private exitControl(): HTMLElement {
    const button = makeElement(this.root.ownerDocument, "button", "match-exit", "← Sair da sala");
    button.type = "button";
    button.setAttribute("aria-label", "Sair da sala e voltar ao client");
    button.addEventListener("click", () => this.onExit?.());
    return button;
  }

  private render(): void {
    const view = this.view();
    this.root.replaceChildren();
    this.root.className = "match-outlet remote-match-outlet";
    const shell = makeElement(this.root.ownerDocument, "div", "game-shell remote-game-shell");
    shell.dataset.spectator = String(this.viewOnly);
    append(shell, this.topEl, this.traitsEl, this.arenaEl, this.foesEl, this.shopEl);
    this.root.append(shell);
    if (!view) {
      this.setStatus("Aguardando o snapshot autoritativo da sala…");
      return;
    }
    const human = this.viewOnly ? view.players[0] : view.players.find((player) => player.player_id === this.playerId);
    const opponent = view.players[1];
    const eightPlayer = view.players.length === 8;
    const presentationActive = this.isCombatPresentationActive(view);
    const state = presentationActive ? "combat" : deriveGameState({ phase: view.phase });
    const resolveArt = this.assetResolver ? (unitId: string) => this.assetResolver?.resolve(unitId) ?? null : undefined;
    const resolveSprite = (unitId: string) => resolveUnitSpriteUrl(this.bundle, this.assetResolver, unitId, this.root.ownerDocument);
    this.root.dataset.gameState = state;
    renderTopBar(this.topEl, view, this.bundle, human?.gold ?? 0, human?.hp ?? 0, human?.level ?? 1, undefined, {
      gameState: state,
      displayPhase: presentationActive ? "combat" : view.phase,
      nextAction: this.viewOnly
        ? "Acompanhe a arena pública. Esta conexão não controla um assento."
        : presentationActive ? "Acompanhe o combate ou ajuste a velocidade." : this.commandPending ? "Aguarde a confirmação do servidor." : "Escolha uma ação no campo.",
      spectator: this.viewOnly,
    });
    this.topEl.append(this.statusEl);
    const brand = this.topEl.querySelector<HTMLElement>(".brand");
    if (brand) brand.append(this.exitControl());
    renderTraits(this.traitsEl, view, this.bundle);
    renderFoes(this.foesEl, view, this.viewOnly ? -1 : this.playerId, eightPlayer, this.viewOnly);
    renderArena(this.arenaEl, human, opponent, this.bundle, this.selectedInstanceId, presentationActive ? "combat" : view.phase, {
      onSelectBench: (id) => { if (this.viewOnly) return; this.selectedInstanceId = this.selectedInstanceId === id ? null : id; this.render(); },
      onSelectCell: (x, y) => {
        if (this.viewOnly) return;
        if (this.selectedInstanceId == null) { this.setStatus("Selecione uma unidade no banco ou no campo, depois o hexágono.", "recoverable"); return; }
        const id = this.selectedInstanceId;
        this.selectedInstanceId = null;
        this.send({ type: "place_unit", instanceId: id, x, y });
      },
      onSell: (instanceId) => { if (!this.viewOnly) this.send({ type: "sell_unit", instanceId }); },
    }, resolveArt, false, resolveSprite, eightPlayer && opponent ? `Jogador ${opponent.player_id + 1}` : "Rival");
    const shopOpen = !this.viewOnly && view.phase === "shop" && !(human?.shop_ready ?? true) && !presentationActive;
    if (this.viewOnly) {
      this.shopEl.replaceChildren(makeElement(this.root.ownerDocument, "p", "shop-guidance spectator-guidance", "Visão pública da rodada · economia e loja dos participantes permanecem privadas."));
      this.shopEl.dataset.shopDecision = "spectator";
    } else {
      renderShopDock(this.shopEl, human, this.bundle, shopOpen, {
        onBuy: (shopIndex) => this.send({ type: "buy_unit", shopIndex }),
        onReroll: () => this.send({ type: "reroll" }),
        onBuyXp: () => this.send({ type: "buy_exp" }),
        onEndShop: () => this.send({ type: "end_shop_phase" }),
        onAutoPlace: () => {
          const cell = firstEmptyCell(view);
          const unit = human?.bench[0];
          if (cell && unit) this.send({ type: "place_unit", instanceId: unit.instance_id, x: cell[0], y: cell[1] });
        },
      }, resolveArt, false, resolveSprite, view.phase, presentationActive, this.commandPending);
    }
    if (this.commandPending || this.connectionClosed) {
      this.arenaEl.querySelectorAll<HTMLButtonElement>("button").forEach((button) => { button.disabled = true; });
      this.shopEl.querySelectorAll<HTMLButtonElement>("button").forEach((button) => { button.disabled = true; });
    }
    if (this.viewOnly) {
      this.shopEl.querySelectorAll<HTMLButtonElement>("button").forEach((button) => { button.disabled = true; });
      const notice = makeElement(
        this.root.ownerDocument,
        "p",
        "remote-spectator-notice",
        "Modo espectador · visão pública com atraso de uma rodada.",
      );
      this.shopEl.append(notice);
    }
    this.updateCombatUnitLabels(view);
    this.syncCombatPresentation(view);
    if (view.phase === "match_end") {
      const banner = this.arenaEl.querySelector<HTMLElement>(".match-over");
      if (banner) banner.textContent = this.viewOnly
        ? view.winner_player == null ? "EMPATE" : `VENCEDOR · JOGADOR ${view.winner_player + 1}`
        : view.winner_player === this.playerId ? "VITÓRIA" : view.winner_player == null ? "EMPATE" : "DERROTA";
      this.handleMatchEnd();
    }
  }
}
