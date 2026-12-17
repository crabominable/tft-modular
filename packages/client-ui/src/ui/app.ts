import { createEightPlayerMatch, createMatch, engineVersion, QA_SEED, readSnapshot, SnapshotContractError } from "../bridge.ts";
import type { WasmMatch } from "../bridge.ts";
import { loadBundleFromFile, loadBundleFromUrl } from "../modLoad.ts";
import { exportReplay, importReplay, MAX_REPLAY_JSON_BYTES, reexecuteReplay } from "../replay.ts";
import type { MatchSnapshot, PluginBundle } from "../types.ts";
import { renderArena } from "./board.ts";
import { ToastQueue } from "./feedback.ts";
import { displayedPhase, renderFoes, renderTopBar, renderTraits } from "./hud.ts";
import { renderShopDock } from "./shop.ts";
import { append, makeElement } from "./dom.ts";
import { dispatchPlacement, dispatchSell } from "./interactions.ts";
import { loadMatchFromFile, loadMatchFromUrl } from "./advanced.ts";
import { combatEventsFingerprint, createCombatPresenter, feedbackForEngineEvent, type CombatPresentation, type CombatPresenter, type PresentationFeedback } from "./combat-events.ts";
import { deriveGameState, GameFlowMachine, OnboardingController, renderOnboarding, type GameState, type OnboardingStepId } from "./onboarding.ts";
import { MotionController } from "./motion.ts";
import { MotionPreference } from "./motion-language.ts";
import { ClientStore } from "../app/store.ts";
import type { PerformanceBudgetMonitor } from "../performanceBudget.ts";
import { ScopedAssetResolver, type PinnedUnitArt, type PinnedUnitSprite } from "./assets.ts";
import { resolveUnitSpriteUrl } from "./sprite-resolver.ts";
import { mountSwirlBackground, PALETTE_PORTAL, type SwirlBackground } from "./swirl-background.ts";

const HUMAN = 0;

function matchOutcome(snapshot: MatchSnapshot): "victory" | "defeat" | "draw" | "unfinished" {
  if (snapshot.phase !== "match_end") return "unfinished";
  if (snapshot.winner_player == null) return "draw";
  return snapshot.winner_player === HUMAN ? "victory" : "defeat";
}

/** Coalescing window so rapid refreshes collapse into a single replay export. */
export const CHECKPOINT_DEBOUNCE_MS = 250;

/** Identity of the last persisted checkpoint: round + phase + engine hash + UI state. */
export function checkpointKeyOf(
  snapshot: Pick<MatchSnapshot, "round" | "phase" | "state_hash">,
  gameState: string,
): string {
  return `${snapshot.round}:${snapshot.phase}:${String(snapshot.state_hash)}:${gameState}`;
}

export class App {
  private readonly appRoot: HTMLElement;
  private match: WasmMatch;
  private bundle: PluginBundle;
  private lastError: string | null = null;
  private selectedInstanceId: number | null = null;
  private feedback!: ToastQueue;
  private topEl: HTMLElement;
  private traitsEl: HTMLElement;
  private arenaEl: HTMLElement;
  private contractErrorEl: HTMLElement;
  private foesEl: HTMLElement;
  private shopEl: HTMLElement;
  private advancedRequest = 0;
  private replayBusy = false;
  private replayStatus = "";
  private replayError = false;
  private combatPresenter: (CombatPresenter & { skipToResult(): void }) | null = null;
  private combatEventsKey: string | null = null;
  private combatPresentation: CombatPresentation | null = null;
  private combatResultReady = false;
  private combatSpeed: 0.5 | 1 | 2 | 4 = 1;
  private readonly combatUnitLabels = new Map<number, string>();
  private readonly onboarding = new OnboardingController();
  private readonly motion = new MotionController();
  private readonly flow = new GameFlowMachine();
  private onboardingEl: HTMLElement;
  private gameState: GameState = "boot";
  private flowError: string | null = null;
  private lastSnapshot: MatchSnapshot | null = null;
  private readonly onExit?: () => void;
  private readonly onOpenResult?: (matchId: string) => void;
  private readonly clientStore = new ClientStore();
  private readonly matchId: string;
  private readonly performanceMonitor?: Pick<PerformanceBudgetMonitor, "recordCombatTick">;
  private checkpointTimer: ReturnType<typeof setTimeout> | null = null;
  private checkpointDisposed = false;
  private lastCheckpointKey: string | null = null;
  private pendingCheckpointKey: string | null = null;
  private motionPreference: MotionPreference | null = null;
  private stopMotionPreference: (() => void) | null = null;
  private assetResolver: ScopedAssetResolver | null = null;
  private swirlBackground: SwirlBackground | null = null;

  dispose(): void {
    this.checkpointDisposed = true;
    // Final checkpoint flush on exit/dispose: clears any pending timer, then
    // performs at most one synchronous export (skipped when state is unchanged).
    this.flushCheckpoint();
    this.motion.dispose();
    this.stopMotionPreference?.();
    this.motionPreference?.dispose();
    this.combatPresenter?.dispose();
    this.combatPresenter = null;
    this.assetResolver?.dispose();
    this.assetResolver = null;
    this.swirlBackground?.dispose();
    this.swirlBackground = null;
    try { this.match.free(); } catch { /* already released bindings are harmless */ }
  }

  constructor(root: HTMLElement, match: WasmMatch, bundle: PluginBundle, onExit?: () => void, matchId = `match-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, performanceMonitor?: Pick<PerformanceBudgetMonitor, "recordCombatTick">, onOpenResult?: (matchId: string) => void, assetFiles?: Map<string, Uint8Array>) {
    this.appRoot = root;
    this.onExit = onExit;
    this.onOpenResult = onOpenResult;
    this.matchId = matchId;
    this.performanceMonitor = performanceMonitor;
    this.match = match; this.bundle = bundle; this.configureAssetResolver(bundle, assetFiles); root.hidden = false; root.dataset.gameState = "boot";
    const doc = root.ownerDocument; const fragment = doc.createDocumentFragment(); const shell = makeElement(doc, "div", "game-shell");
    this.topEl = makeElement(doc, "header", "top-bar"); this.topEl.id = "top"; this.topEl.setAttribute("aria-label", "Estado da partida");
    this.traitsEl = makeElement(doc, "aside", "traits-panel tactical-panel"); this.traitsEl.id = "traits";
    // The shell outlet owns the page landmark/skip-link target; the arena is
    // a nested gameplay region and must not duplicate that id.
    this.arenaEl = makeElement(doc, "section", "arena"); this.arenaEl.id = "match-content"; this.arenaEl.tabIndex = -1; this.arenaEl.setAttribute("aria-label", "Campo de batalha");
    this.contractErrorEl = makeElement(doc, "p", "contract-error");
    this.contractErrorEl.hidden = true;
    this.contractErrorEl.setAttribute("role", "alert");
    this.contractErrorEl.setAttribute("aria-live", "assertive");
    this.contractErrorEl.setAttribute("aria-atomic", "true");
    this.foesEl = makeElement(doc, "aside", "foes-panel tactical-panel"); this.foesEl.id = "foes";
    this.shopEl = makeElement(doc, "footer", "shop-dock tactical-panel"); this.shopEl.id = "shop"; this.shopEl.setAttribute("aria-label", "Loja");
    this.onboardingEl = makeElement(doc, "div", "onboarding-host"); this.onboardingEl.id = "onboarding";
    const advanced = makeElement(doc, "details", "advanced"); append(advanced, makeElement(doc, "summary", undefined, "Carregar coleção (ZIP / URL)"));
    const panel = makeElement(doc, "div", "panel tactical-panel"); const description = makeElement(doc, "p", "advanced-description", "Carregue uma coleção sua ou de um amigo. O sistema valida JSON, limites, hashes e replay; não executa código do pack.");
    const fileLabel = makeElement(doc, "label", undefined, "Zip"); const file = makeElement(doc, "input"); file.type = "file"; file.id = "adv-file"; file.accept = ".zip,application/zip"; append(fileLabel, file);
    const urlLabel = makeElement(doc, "label", undefined, "URL"); const url = makeElement(doc, "input"); url.type = "url"; url.id = "adv-url"; url.placeholder = "https://…/pack.zip"; append(urlLabel, url);
    const urlLoad = makeElement(doc, "button", "btn-tft tactical-button advanced-action", "Carregar URL"); urlLoad.type = "button"; urlLoad.id = "adv-url-load";
    const urlRetry = makeElement(doc, "button", "btn-tft tactical-button advanced-action", "Tentar novamente"); urlRetry.type = "button"; urlRetry.id = "adv-url-retry"; urlRetry.hidden = true;
    const reload = makeElement(doc, "button", "btn-tft tactical-button advanced-action", "Recarregar reference-mod"); reload.type = "button"; reload.id = "adv-reload";
    const status = makeElement(doc, "p", "status advanced-status"); status.id = "adv-status"; status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
    const error = makeElement(doc, "p", "error advanced-error"); error.id = "adv-err";
    error.setAttribute("role", "alert");
    append(panel, description, fileLabel, urlLabel, urlLoad, urlRetry, reload, status, error); append(advanced, panel);
    append(shell, this.topEl, advanced, this.onboardingEl, this.traitsEl, this.arenaEl, this.contractErrorEl, this.foesEl, this.shopEl);
    append(fragment, shell); root.replaceChildren(fragment); this.feedback = new ToastQueue(root, 3);
    this.swirlBackground = mountSwirlBackground(root, PALETTE_PORTAL, {
      reducedMotion: this.prefersReducedMotion(),
      resolutionScale: 0.5,
    });
    this.bindMotionPreference();
    root.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || this.selectedInstanceId == null) return;
      event.preventDefault();
      this.selectedInstanceId = null;
      this.refresh();
    });
    this.wireAdvanced(root);
    root.addEventListener("tft-sell", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const sell = target.closest<HTMLElement>("[data-sell]");
      if (sell && !sell.matches(":disabled")) this.sellUnit(Number(sell.dataset.sell));
    });
    this.refresh();
  }

  private wireAdvanced(root: HTMLElement): void {
    const err = root.querySelector<HTMLElement>("#adv-err");
    const status = root.querySelector<HTMLElement>("#adv-status");
    const file = root.querySelector<HTMLInputElement>("#adv-file");
    const url = root.querySelector<HTMLInputElement>("#adv-url");
    const urlLoad = root.querySelector<HTMLButtonElement>("#adv-url-load");
    const urlRetry = root.querySelector<HTMLButtonElement>("#adv-url-retry");
    if (!err || !status || !file || !url || !urlLoad || !urlRetry) return;

    let lastUrl = "";
    const setUrlBusy = (busy: boolean, message = ""): void => {
      url.disabled = busy;
      urlLoad.disabled = busy;
      urlRetry.disabled = busy;
      urlLoad.textContent = busy ? "Carregando…" : "Carregar URL";
      if (message) status.textContent = message;
    };
    const setError = (error: unknown, canRetry: boolean): void => {
      err.textContent = error instanceof Error ? error.message : String(error);
      urlRetry.hidden = !canRetry;
      status.textContent = "Falha ao carregar o pack.";
    };
    const loadUrlMatch = async (requestedUrl = url.value.trim()): Promise<void> => {
      if (urlLoad.disabled) return;
      if (!requestedUrl) {
        err.textContent = "Informe uma URL de pack.";
        urlRetry.hidden = true;
        status.textContent = "";
        return;
      }
      lastUrl = requestedUrl;
      const requestId = ++this.advancedRequest;
      err.textContent = "";
      urlRetry.hidden = true;
      this.setGameState("mod-loading");
      setUrlBusy(true, "Baixando e compilando pack…");
      try {
        const prepared = await loadMatchFromUrl(requestedUrl, loadBundleFromUrl, createMatch, QA_SEED);
        if (requestId !== this.advancedRequest) return;
        this.replaceMatch(prepared.match, prepared.bundle);
        status.textContent = `Pack carregado: ${prepared.bundle.manifest.name}${prepared.fromCache ? " (cache)" : ""}`;
      } catch (error) {
        if (requestId !== this.advancedRequest) return;
        this.setGameState("error", error instanceof Error ? error.message : String(error));
        setError(error, true);
      } finally {
        if (requestId === this.advancedRequest) setUrlBusy(false);
      }
    };

    urlLoad.addEventListener("click", () => { void loadUrlMatch(); });
    urlRetry.addEventListener("click", () => { void loadUrlMatch(lastUrl || url.value.trim()); });
    url.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void loadUrlMatch();
      }
    });
    root.querySelector("#adv-reload")?.addEventListener("click", () => { location.href = "/?autoload=1"; });
    file.addEventListener("change", async (event) => {
      const selectedFile = (event.target as HTMLInputElement).files?.[0]; if (!selectedFile) return;
      const requestId = ++this.advancedRequest;
      err.textContent = "";
      urlRetry.hidden = true;
      this.setGameState("mod-loading");
      setUrlBusy(true, "Carregando e compilando arquivo…");
      try {
        const bundle = await loadBundleFromFile(selectedFile);
        const prepared = await loadMatchFromFile(bundle, createMatch, QA_SEED);
        if (requestId !== this.advancedRequest) return;
        this.replaceMatch(prepared.match, prepared.bundle);
        status.textContent = `Pack carregado: ${prepared.bundle.manifest.name}`;
      } catch (error) {
        if (requestId !== this.advancedRequest) return;
        this.setGameState("error", error instanceof Error ? error.message : String(error));
        setError(error, false);
      } finally {
        if (requestId === this.advancedRequest) setUrlBusy(false);
      }
    });
  }

  private replaceMatch(match: WasmMatch, bundle: PluginBundle): void {
    this.motion.dispose();
    this.combatPresenter?.dispose();
    this.combatPresenter = null;
    this.combatEventsKey = null;
    this.combatPresentation = null;
    this.combatResultReady = false;
    this.arenaEl.querySelector<HTMLElement>("[data-combat-host]")?.remove();
    try { this.match.free(); } catch { /* already released bindings are harmless */ }
    if (bundle !== this.bundle) this.configureAssetResolver(bundle);
    this.match = match;
    this.bundle = bundle;
    this.selectedInstanceId = null;
    this.lastError = null;
    this.flowError = null;
    this.gameState = "boot";
    this.appRoot.dataset.gameState = "boot";
    this.lastCheckpointKey = null;
    this.pendingCheckpointKey = null;
    this.clearContractError();
    this.refresh();
  }

  private configureAssetResolver(bundle: PluginBundle, files?: Map<string, Uint8Array>): void {
    this.assetResolver?.dispose();
    this.assetResolver = null;
    if (!files) return;
    const metadata = new Map<string, PinnedUnitArt>();
    const spriteMetadata = new Map<string, PinnedUnitSprite>();
    for (const unit of bundle.units) if (unit.art) metadata.set(unit.id, unit.art);
    for (const unit of bundle.units) if (unit.sprite) spriteMetadata.set(unit.id, unit.sprite);
    if (metadata.size > 0 || spriteMetadata.size > 0) this.assetResolver = new ScopedAssetResolver(files, metadata, spriteMetadata);
  }

  private setGameState(state: GameState, error: string | null = null): void {
    this.gameState = this.flow.set(state, error);
    this.flowError = error;
    this.appRoot.dataset.gameState = state;
    this.requestCheckpoint();
    this.renderFlow(this.lastSnapshot);
  }

  private nextAction(snapshot: MatchSnapshot | null): string {
    if (this.gameState === "error") return "Tente novamente ou carregue um pack válido.";
    if (this.gameState === "mod-loading") return "Aguarde a validação do pack.";
    if (this.gameState === "combat") return "Acompanhe o combate ou ajuste a velocidade.";
    if (this.gameState === "result") return "Leia o resultado e escolha jogar novamente.";
    if (snapshot?.phase === "shop") {
      const step = this.onboarding.snapshot().current?.id;
      if (step === "buy") return "Compre uma unidade na loja.";
      if (step === "place") return "Coloque uma unidade em uma casa livre.";
      if (step === "end-shop") return "Confirme Pronto para iniciar o combate.";
    }
    return "Escolha a próxima ação no tabuleiro.";
  }

  private renderFlow(snapshot: MatchSnapshot | null, presentationActive = false): void {
    if (!this.onboardingEl) return;
    const progress = this.onboarding.snapshot();
    const displayState: GameState = presentationActive ? "combat" : this.gameState;
    const finalOutcome = snapshot ? matchOutcome(snapshot) : "unfinished";
    const result = displayState === "result" && finalOutcome !== "unfinished" ? finalOutcome : undefined;
    renderOnboarding(this.onboardingEl, progress, {
      gameState: displayState,
      result,
      error: this.flowError,
      nextAction: presentationActive ? "Acompanhe o combate ou ajuste a velocidade." : this.nextAction(snapshot),
      onNext: () => { this.onboarding.completeCurrent(); this.refresh(); },
      onDismiss: () => { this.onboarding.dismiss(); this.refresh(); },
      onReopen: () => { this.onboarding.reopen(); this.refresh(); },
      onRestart: () => { void this.restartMatch(); },
    });
  }

  private async restartMatch(): Promise<void> {
    if (this.gameState === "mod-loading") return;
    this.setGameState("mod-loading");
    try {
      this.clientStore.clearInProgressMatch();
      const { modHash: _modHash, ...plugin } = this.bundle;
      const seed = this.match.seed();
      const match = this.match.is_eight_player()
        ? await createEightPlayerMatch(plugin, seed, this.bundle.modHash)
        : await createMatch(plugin, seed, this.bundle.modHash);
      this.onboarding.reset();
      this.replaceMatch(match, this.bundle);
    } catch (error) {
      this.setGameState("error", error instanceof Error ? error.message : String(error));
      this.toast(this.flowError ?? "Não foi possível reiniciar a partida.");
    }
  }

  private snapshot(): MatchSnapshot | null {
    try {
      const snapshot = readSnapshot(this.match);
      this.clearContractError();
      return snapshot;
    } catch (error) {
      if (!(error instanceof SnapshotContractError)) throw error;
      this.lastError = error.message;
      this.setGameState("error", error.message);
      this.showContractError(error.message);
      this.toast(error.message);
      return null;
    }
  }
  private showContractError(message: string): void {
    this.contractErrorEl.textContent = `Erro de contrato do estado da partida. Recarregue a partida ou verifique o pack. Detalhes: ${message}`;
    this.contractErrorEl.hidden = false;
  }
  private clearContractError(): void {
    this.contractErrorEl.textContent = "";
    this.contractErrorEl.hidden = true;
  }
  private toast(message: string): void { this.feedback.push(message); }
  private setReplayStatus(message: string, error = false): void {
    this.replayStatus = message;
    this.replayError = error;
    this.refresh();
  }
  private replayState() {
    return {
      state: { busy: this.replayBusy, message: this.replayStatus, error: this.replayError },
      actions: {
        onExport: () => { void this.exportCurrentReplay(); },
        onImport: (file: File) => { void this.importReplayFile(file); },
        onCopyHash: () => { void this.copyCurrentHash(); },
      },
    };
  }
  private async exportCurrentReplay(): Promise<void> {
    if (this.replayBusy) return;
    this.replayBusy = true;
    this.setReplayStatus("Preparando exportação…");
    try {
      const snapshot = this.snapshot();
      if (!snapshot) throw new Error("Não foi possível ler o estado atual da partida.");
      const json = exportReplay(this.match, this.bundle.modHash ?? "");
      this.clientStore.addReplay({ id: this.matchId, name: `${this.bundle.manifest.name} · Rodada ${snapshot.round}`, collectionId: this.bundle.manifest.id, collectionName: this.bundle.manifest.name, result: matchOutcome(snapshot), round: snapshot.round, duration: "local", createdAt: new Date().toISOString(), hash: String(snapshot.state_hash), packHash: this.bundle.modHash, payload: json, replayValidated: true });
      const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "tft-replay.json";
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      this.setReplayStatus("Replay exportado com sucesso.");
    } catch (error) {
      this.setReplayStatus(error instanceof Error ? error.message : String(error), true);
      this.toast(this.replayStatus);
    } finally {
      this.replayBusy = false;
      this.refresh();
    }
  }
  private async importReplayFile(file: File): Promise<void> {
    if (this.replayBusy) return;
    this.replayBusy = true;
    this.setReplayStatus("Validando replay…");
    try {
      if (file.size > MAX_REPLAY_JSON_BYTES) throw new Error(`ReplayTooLarge: file ${file.size} > ${MAX_REPLAY_JSON_BYTES}`);
      const replay = importReplay(await file.text(), { modHash: this.bundle.modHash, legacyModId: this.bundle.manifest.id, engineVersion: await engineVersion() });
      const prepared = await reexecuteReplay(replay, this.bundle);
      this.replaceMatch(prepared.match as WasmMatch, this.bundle);
      this.setReplayStatus("Replay importado com sucesso.");
    } catch (error) {
      this.setReplayStatus(error instanceof Error ? error.message : String(error), true);
      this.toast(this.replayStatus);
    } finally {
      this.replayBusy = false;
      this.refresh();
    }
  }
  private async copyCurrentHash(): Promise<void> {
    if (this.replayBusy) return;
    this.replayBusy = true;
    this.setReplayStatus("Copiando hash…");
    try {
      const snapshot = this.snapshot();
      if (!snapshot) throw new Error("Não foi possível ler o hash da partida.");
      if (!navigator.clipboard) throw new Error("A área de transferência não está disponível.");
      await navigator.clipboard.writeText(String(snapshot.state_hash));
      this.setReplayStatus("Hash copiado com sucesso.");
    } catch (error) {
      this.setReplayStatus(error instanceof Error ? error.message : String(error), true);
      this.toast(this.replayStatus);
    } finally {
      this.replayBusy = false;
      this.refresh();
    }
  }
  private applyCmd(command: object): boolean {
    this.lastError = null;
    let upgraded: { instanceId: number; defId: string; star: number } | null = null;
    let engineFeedback: PresentationFeedback[] = [];
    const commandType = (command as { type?: unknown }).type;
    const preCombatSnapshot = commandType === "end_shop_phase" ? this.snapshot() : null;
    try {
      const rawEvents = this.match.apply(HUMAN, JSON.stringify(command));
      const events = JSON.parse(rawEvents) as Array<Record<string, unknown>>;
      engineFeedback = events.map((entry) => feedbackForEngineEvent(entry as { type: string; instance_id?: number }));
      const event = events.filter((entry) => entry.type === "unit_upgraded").pop();
      if (event && typeof event.instance_id === "number" && typeof event.def_id === "string" && typeof event.star === "number") {
        upgraded = { instanceId: event.instance_id, defId: event.def_id, star: event.star };
      }
    }
    catch (error) { this.lastError = error instanceof Error ? error.message : String(error); this.toast(this.lastError); }
    const finalCombatSnapshot = preCombatSnapshot ? this.snapshot() : null;
    if (preCombatSnapshot && finalCombatSnapshot?.combat_events) {
      const personalPairing = finalCombatSnapshot.last_combat_result?.pairings?.find(
        (pairing) => pairing.player_a === HUMAN || pairing.player_b === HUMAN,
      );
      const personalSeats = personalPairing
        ? new Set([personalPairing.player_a, personalPairing.player_b])
        : null;
      const presentationEvents = personalSeats
        ? finalCombatSnapshot.combat_events
            .filter((entry) => personalSeats.has(Math.floor(entry.source / 0x1000000)) || personalSeats.has(Math.floor(entry.target / 0x1000000)))
            .map((entry, sequence) => ({ ...entry, sequence }))
        : finalCombatSnapshot.combat_events;
      this.combatPresentation = {
        preCombatSnapshot,
        events: presentationEvents.map((event) => ({ ...event })),
        finalSnapshot: finalCombatSnapshot,
      };
      this.combatResultReady = false;
      this.combatEventsKey = null;
    }
    this.refresh();
    this.playEngineFeedback(engineFeedback);
    if (upgraded) {
      const target = this.arenaEl.querySelector<HTMLElement>(`[data-instance-id="${upgraded.instanceId}"], [data-id="${upgraded.instanceId}"]`) ?? this.arenaEl;
      if (!this.prefersReducedMotion()) this.motion.play(`upgrade:${upgraded.instanceId}`, target, "motion-upgrade", 620);
      const name = this.bundle.units.find((unit) => unit.id === upgraded.defId)?.name ?? upgraded.defId;
      this.toast(`${name} evoluiu para ${upgraded.star} estrelas.`);
    }
    return this.lastError == null;
  }

  /** Persist the current replay checkpoint; skips the export when state is unchanged. */
  private checkpoint(): boolean {
    try {
      const snapshot = this.lastSnapshot;
      if (!snapshot || !this.bundle.modHash) return false;
      const key = checkpointKeyOf(snapshot, this.gameState);
      if (key === this.lastCheckpointKey) return false;
      const payload = exportReplay(this.match, this.bundle.modHash);
      const replay = importReplay(payload, { modHash: this.bundle.modHash });
      const base = {
        id: this.matchId,
        collectionId: this.bundle.manifest.id,
        collectionName: this.bundle.manifest.name,
        collectionHash: this.bundle.modHash,
        engineVersion: replay.engine_version,
        round: snapshot.round,
        stateHash: String(snapshot.state_hash),
        replayPayload: payload,
        updatedAt: new Date().toISOString(),
      };
      if (snapshot.phase === "match_end") {
        this.clientStore.addReplay({
          id: this.matchId,
          name: `${this.bundle.manifest.name} · Rodada ${snapshot.round}`,
          collectionId: this.bundle.manifest.id,
          collectionName: this.bundle.manifest.name,
          result: matchOutcome(snapshot),
          round: snapshot.round,
          duration: "local",
          createdAt: base.updatedAt,
          hash: base.stateHash,
          packHash: this.bundle.modHash,
          payload,
          replayValidated: true,
        });
      } else {
        this.clientStore.setInProgressMatch(base);
      }
      this.lastCheckpointKey = key;
      this.pendingCheckpointKey = null;
      return true;
    } catch {
      // A checkpoint is best effort; keep the current match visible when storage/export is unavailable.
      return false;
    }
  }

  /**
   * Schedule a checkpoint for a relevant transition (state/round/command).
   * Steady-state refreshes reuse the last persisted key and schedule nothing;
   * rapid transitions coalesce into the single pending timer.
   */
  private requestCheckpoint(): void {
    if (this.checkpointDisposed) return;
    const snapshot = this.lastSnapshot;
    if (!snapshot || !this.bundle.modHash) return;
    const key = checkpointKeyOf(snapshot, this.gameState);
    if (key === this.lastCheckpointKey) return;
    this.pendingCheckpointKey = key;
    if (this.checkpointTimer) return;
    const timer = setTimeout(() => {
      this.checkpointTimer = null;
      if (this.checkpointDisposed) return;
      this.pendingCheckpointKey = null;
      this.checkpoint();
    }, CHECKPOINT_DEBOUNCE_MS);
    const scoped = timer as unknown as { unref?: () => void };
    if (typeof scoped?.unref === "function") scoped.unref();
    this.checkpointTimer = timer;
  }

  /**
   * Mandatory final flush: drops any pending timer and persists at most once.
   * Never schedules new work, so it is safe to call after dispose.
   */
  private flushCheckpoint(): boolean {
    if (this.checkpointTimer) {
      clearTimeout(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    this.pendingCheckpointKey = null;
    return this.checkpoint();
  }
  private applyGuided(command: object, step: OnboardingStepId): void {
    if (this.applyCmd(command)) {
      this.onboarding.complete(step);
      this.refresh();
      if (step === "end-shop") this.appRoot.ownerDocument.defaultView?.scrollTo(0, 0);
      const motionClass = step === "buy" ? "motion-buy" : step === "end-shop" ? "motion-phase" : "motion-result";
      const target = step === "buy" || step === "end-shop" ? this.shopEl : this.arenaEl;
      if (!this.prefersReducedMotion()) this.motion.play(`guided:${step}`, target, motionClass, step === "result" ? 350 : 200);
    }
  }
  private firstEmptyCell(snapshot: MatchSnapshot): [number, number] | null { const board = snapshot.players[0]?.board ?? []; for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) if (!board.some((entry) => entry.cell[0] === x && entry.cell[1] === y)) return [x, y]; return null; }
  private autoPlace(): void { let placed = false; for (let guard = 0; guard < 16; guard++) { const snapshot = this.snapshot(); if (!snapshot || snapshot.phase !== "shop") break; const human = snapshot.players[0]; if (!human || human.bench.length === 0) break; const cell = this.firstEmptyCell(snapshot); if (!cell) break; this.applyCmd({ type: "place_unit", unit_instance_id: human.bench[0]!.instance_id, cell }); if (this.lastError) break; placed = true; } if (placed) { this.onboarding.complete("place"); this.refresh(); this.motion.play("placement", this.arenaEl, "motion-place", 200); } }
  private placeSelected(x: number, y: number): void {
    const selected = this.selectedInstanceId;
    if (selected == null) { this.toast("Selecione uma unidade no banco ou no campo, depois o hexágono."); return; }
    this.selectedInstanceId = null;
    const applied = dispatchPlacement(selected, x, y, (command) => this.applyCmd(command));
    if (!applied || this.lastError) this.selectedInstanceId = selected;
    if (!applied || this.lastError) this.refresh();
  }
  private sellUnit(instanceId: number): void {
    const wasSelected = this.selectedInstanceId === instanceId;
    if (wasSelected) this.selectedInstanceId = null;
    dispatchSell(instanceId, (command) => this.applyCmd(command));
    if (!this.lastError) this.motion.play(`sell:${instanceId}`, this.shopEl, "motion-sell", 200);
    if (this.lastError && wasSelected) { this.selectedInstanceId = instanceId; this.refresh(); }
  }

  private renderExitControl(): void {
    if (!this.onExit) return;
    const exit = makeElement(this.appRoot.ownerDocument, "button", "match-exit", "← Client");
    exit.type = "button";
    exit.setAttribute("aria-label", "Voltar para o client");
    exit.addEventListener("click", () => this.onExit?.());
    this.topEl.querySelector<HTMLElement>(".brand")?.append(exit);
  }

  private prefersReducedMotion(): boolean {
    const local = typeof document !== "undefined" && document.documentElement.classList.contains("reduced-motion");
    const persisted = this.clientStore.preference("reducedMotion");
    return local || persisted || this.motionPreference?.reduced === true;
  }

  private bindMotionPreference(): void {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const storage = {
      get: (key: string): string | undefined => { try { return window.localStorage.getItem(key) ?? undefined; } catch { return undefined; } },
      set: (key: string, value: string): void => { try { window.localStorage.setItem(key, value); } catch { /* storage is optional */ } },
    };
    this.motionPreference = new MotionPreference(window.matchMedia("(prefers-reduced-motion: reduce)"), storage);
    this.stopMotionPreference = this.motionPreference.subscribe(() => this.applyMotionPreference());
    this.applyMotionPreference();
  }

  private applyMotionPreference(): void {
    const reduced = this.prefersReducedMotion();
    this.motion.setReducedMotion(reduced);
    this.combatPresenter?.setReducedMotion(reduced);
    if (this.swirlBackground) {
      if (reduced) this.swirlBackground.pause();
      else this.swirlBackground.play();
    }
  }

  private playEngineFeedback(feedback: PresentationFeedback[]): void {
    if (this.prefersReducedMotion()) return;
    for (const event of feedback) {
      if (event.kind === "unknown") continue;
      const instanceId = event.affectedInstanceIds[0];
      const target = instanceId == null
        ? (event.kind === "result" ? this.arenaEl : this.shopEl)
        : this.appRoot.querySelector<HTMLElement>(`[data-instance-id="${instanceId}"], [data-id="${instanceId}"]`) ?? this.arenaEl;
      const className = event.kind === "purchase" ? "motion-buy"
        : event.kind === "place" ? "motion-place"
        : event.kind === "sell" ? "motion-sell"
        : event.kind === "result" ? "motion-result" : "motion-feedback";
      const duration = event.kind === "result" ? 420 : event.kind === "purchase" || event.kind === "place" || event.kind === "sell" ? 180 : 120;
      this.motion.play(`engine:${event.kind}:${instanceId ?? "surface"}`, target, className, duration);
    }
  }

  private isCombatPresentationActive(snapshot: MatchSnapshot): boolean {
    return this.combatPresentation?.finalSnapshot.state_hash === snapshot.state_hash && !this.combatResultReady;
  }

  private updateCombatUnitLabels(snapshot: MatchSnapshot): void {
    this.combatUnitLabels.clear();
    const names = new Map(this.bundle.units.map((unit) => [unit.id, unit.name]));
    for (const player of snapshot.players) {
      for (const unit of player.board) {
        const name = names.get(unit.def_id) ?? unit.def_id;
        const combatId = player.player_id * 0x1000000 + unit.instance_id;
        this.combatUnitLabels.set(unit.instance_id, name);
        this.combatUnitLabels.set(combatId, player.player_id === HUMAN ? name : `Rival · ${name}`);
      }
    }
  }

  private syncCombatPresentation(snapshot: MatchSnapshot): void {
    const host = this.arenaEl.querySelector<HTMLElement>("[data-combat-host]");
    if (!host) return;
    if (!this.combatPresenter) {
      this.combatPresenter = createCombatPresenter(host, {
        onCombatTick: (tick) => this.performanceMonitor?.recordCombatTick(tick),
        resolveUnitLabel: (id) => this.combatUnitLabels.get(id) ?? `Unidade #${id}`,
        onSpeed: (speed) => {
          if (speed === 0.5 || speed === 1 || speed === 2 || speed === 4) this.combatSpeed = speed;
        },
        onComplete: (presentation) => {
          if (presentation && presentation === this.combatPresentation && !this.combatResultReady) {
            this.combatResultReady = true;
            this.refresh();
          }
        },
      });
    }
    const events = snapshot.combat_events ?? [];
    const key = `${snapshot.round}:${snapshot.phase}:${combatEventsFingerprint(events)}`;
    if (key === this.combatEventsKey) return;
    this.combatEventsKey = key;
    const presentation = this.combatPresentation?.finalSnapshot.state_hash === snapshot.state_hash
      ? this.combatPresentation
      : { preCombatSnapshot: snapshot, events, finalSnapshot: snapshot };
    this.combatPresenter.start(presentation, { reducedMotion: this.prefersReducedMotion(), speed: this.combatSpeed });
  }

  private renderResultPanel(snapshot: MatchSnapshot): void {
    this.arenaEl.querySelector<HTMLElement>("[data-result-panel]")?.remove();
    if (snapshot.phase !== "match_end") return;
    const won = snapshot.winner_player === HUMAN;
    const title = snapshot.winner_player == null ? "Empate" : won ? "Vitória" : "Derrota";
    const panel = makeElement(this.arenaEl.ownerDocument, "section", "match-result-panel");
    panel.dataset.result = won ? "victory" : snapshot.winner_player == null ? "draw" : "defeat";
    panel.dataset.resultPanel = "true";
    panel.setAttribute("aria-labelledby", "match-result-title");
    const eyebrow = makeElement(this.arenaEl.ownerDocument, "p", "eyebrow", "RESULTADO DA RODADA");
    const heading = makeElement(this.arenaEl.ownerDocument, "h2", undefined, title); heading.id = "match-result-title";
    const detail = makeElement(this.arenaEl.ownerDocument, "p", "match-result-detail", `Rodada ${snapshot.round}. O resultado foi calculado pelo motor determinístico.`);
    const actions = makeElement(this.arenaEl.ownerDocument, "div", "match-result-actions");
    const again = makeElement(this.arenaEl.ownerDocument, "button", "button button-primary", "Jogar novamente") as HTMLButtonElement;
    again.type = "button"; again.addEventListener("click", () => { void this.restartMatch(); });
    const exit = makeElement(this.arenaEl.ownerDocument, "button", "button button-quiet", "Voltar ao client") as HTMLButtonElement;
    exit.type = "button"; exit.addEventListener("click", () => this.onExit?.());
    const result = makeElement(this.arenaEl.ownerDocument, "button", "button button-secondary", "Abrir resultado completo") as HTMLButtonElement;
    result.type = "button";
    result.addEventListener("click", () => {
      const persisted = this.checkpoint() || this.clientStore.replayById(this.matchId) !== undefined;
      if (persisted) this.onOpenResult?.(this.matchId);
      else this.toast("Não foi possível salvar o resultado local agora.");
    });
    append(actions, again, result, exit); append(panel, eyebrow, heading, detail, actions); this.arenaEl.append(panel);
  }

  private refresh(): void {
    const snapshot = this.snapshot(); if (!snapshot) { this.renderFlow(this.lastSnapshot); return; }
    this.lastSnapshot = snapshot;
    this.gameState = this.flow.set(deriveGameState({ phase: snapshot.phase, error: this.flowError }), this.flowError);
    this.appRoot.dataset.gameState = this.gameState;
    const human = snapshot.players.find((player) => player.player_id === HUMAN);
    const isEightPlayer = this.match.is_eight_player();
    const presentationActive = this.isCombatPresentationActive(snapshot);
    const lastPairing = snapshot.last_combat_result?.pairings?.find((pairing) => pairing.player_a === HUMAN || pairing.player_b === HUMAN);
    const scheduledPairing = snapshot.scheduled_pairings?.find(([playerA, playerB]) => playerA === HUMAN || playerB === HUMAN);
    const visiblePairing: readonly [number, number] | undefined = isEightPlayer
      ? lastPairing
        ? [lastPairing.player_a, lastPairing.player_b]
        : scheduledPairing
      : undefined;
    const opponentId = visiblePairing ? visiblePairing[0] === HUMAN ? visiblePairing[1] : visiblePairing[0] : 1;
    const ai = snapshot.players.find((player) => player.player_id === opponentId);
    const shopOpen = snapshot.phase === "shop" && !(human?.shop_ready ?? true) && !presentationActive;
    const resolveArt = this.assetResolver ? (unitId: string) => this.assetResolver?.resolve(unitId) ?? null : undefined;
    const resolveSprite = (unitId: string) => resolveUnitSpriteUrl(this.bundle, this.assetResolver, unitId, this.appRoot.ownerDocument);
    this.updateCombatUnitLabels(snapshot);
    const outcome = matchOutcome(snapshot);
    renderTopBar(this.topEl, snapshot, this.bundle, human?.gold ?? 0, human?.hp ?? 0, human?.level ?? 1, this.replayState(), { gameState: presentationActive ? "combat" : this.gameState, displayPhase: displayedPhase(snapshot.phase, presentationActive), nextAction: presentationActive ? "Acompanhe o combate ou ajuste a velocidade." : this.nextAction(snapshot), feedback: snapshot.phase === "match_end" ? (outcome === "victory" ? "Vitória confirmada" : outcome === "defeat" ? "Derrota registrada" : "Empate confirmado") : undefined }); this.renderExitControl(); renderTraits(this.traitsEl, snapshot, this.bundle); renderFoes(this.foesEl, snapshot, HUMAN, isEightPlayer);
    renderArena(this.arenaEl, human, ai, this.bundle, this.selectedInstanceId, presentationActive ? "combat" : snapshot.phase, { onSelectBench: (id) => { this.selectedInstanceId = this.selectedInstanceId === id ? null : id; this.refresh(); }, onSelectCell: (x, y) => { if (this.selectedInstanceId == null) { this.toast("Selecione uma unidade no banco, depois o hexágono."); return; } const id = this.selectedInstanceId; this.selectedInstanceId = null; if (this.applyCmd({ type: "place_unit", unit_instance_id: id, cell: [x, y] })) { this.onboarding.complete("place"); this.refresh(); this.motion.play("placement", this.arenaEl, "motion-place", 180); } } }, resolveArt, true, resolveSprite, isEightPlayer && ai ? `Jogador ${ai.player_id + 1}` : "Rival");
    if (snapshot.phase === "match_end" && !presentationActive) { const banner = this.arenaEl.querySelector(".match-over"); if (banner) banner.textContent = outcome === "victory" ? "VITÓRIA" : outcome === "defeat" ? "DERROTA" : "EMPATE"; this.onboarding.complete("result"); this.renderResultPanel(snapshot); }
    renderShopDock(this.shopEl, human, this.bundle, shopOpen, { onBuy: (index) => this.applyGuided({ type: "buy_unit", shop_index: index }, "buy"), onReroll: () => this.applyCmd({ type: "reroll" }), onBuyXp: () => this.applyCmd({ type: "buy_exp" }), onEndShop: () => this.applyGuided({ type: "end_shop_phase" }, "end-shop"), onAutoPlace: () => this.autoPlace() }, resolveArt, true, resolveSprite, snapshot.phase, presentationActive, false);
    this.syncCombatPresentation(snapshot);
    this.renderFlow(snapshot, this.isCombatPresentationActive(snapshot));
    this.requestCheckpoint();
  }
}
