import { AppRouter, hrefForRoute, parseRoute, serializeRoute, type AppRoute, type ClientScreen, type Route } from "./router.ts";
import { RouteRendererController, type RendererCleanup, type RouteRendererContext, type RenderSurface, type RouteRendererServices } from "./render-route.ts";
import { icon } from "./icons.ts";
import { ClientStore, type CollectionRecord as ClientCollectionRecord } from "./store.ts";
import { applySettingsToRoot, toggleCollectionFavorite, DEFAULT_COLLECTION_METADATA, withBundledCollection, type AppState, type CollectionRecord as PersistedCollectionRecord } from "./persistence.ts";
import { renderClientHome } from "../screens/client-home.ts";
import { renderOnboarding } from "../screens/onboarding.ts";
import { renderProfile, renderSettings } from "../screens/profile.ts";
import { renderCollectionDetail, renderCollections } from "../screens/collections.ts";
import { blankWorkshopDraft, buildWorkshopBundle, renderWorkshop, validateWorkshopDraft, workshopValidationErrors, type WorkshopDraft, type WorkshopFieldErrors, type WorkshopStep } from "../screens/workshop.ts";
import { cacheValidatedPackFiles, installValidatedCollection, loadBundleFromCache, loadBundleFromFile, loadBundleFromPackFiles, loadBundleFromUrl, loadDefaultReference, validateBundle } from "../modLoad.ts";
import { getCachedContentRecord } from "../modCache.ts";
import { importPhaseForError, initialImportStatus, type ImportStatus } from "../ui/advanced.ts";
import { sessionCollectionMetadata } from "./collection-runtime.ts";
import type { PluginBundle } from "../types.ts";
import { importReplay, REPLAY_API_VERSION } from "../replay.ts";
import { LocalMultiplayerClient, type LocalClientHandlers } from "../multiplayer/local-client.ts";
import { PublicMultiplayerService } from "../multiplayer/public-client.ts";
import { publicMultiplayerConfigFromEnv, type PublicConfigStatus } from "../multiplayer/public-auth.ts";
import type { RemoteMatchTransport } from "../multiplayer/remote-transport.ts";
import type { LocalServerInput } from "../screens/lobby.ts";
import { renderPublicSite } from "../screens/public-site.ts";
import { renderDocs as renderDocsScreen } from "../screens/docs.ts";
import { renderLobby } from "../screens/lobby.ts";
import { renderReplayDetail, resolveReplayDetail } from "../screens/replay-detail.ts";
import { renderResult, resultFromReplay } from "../screens/result.ts";
import { applyRouteMetadata } from "./meta.ts";
import { showDialog } from "../ui/feedback.ts";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

function shortHash(value: string): string {
  return value.length > 12 ? value.slice(0, 8) + "…" + value.slice(-4) : value;
}

function replayResultLabel(result: "victory" | "defeat" | "draw" | "unfinished"): string {
  return result === "victory" ? "VITÓRIA" : result === "defeat" ? "DERROTA" : result === "draw" ? "EMPATE" : "EM ABERTO";
}

function replayResultClass(result: "victory" | "defeat" | "draw" | "unfinished"): string {
  return result === "victory" ? "win" : result === "defeat" ? "loss" : result;
}

const clientNav: Array<{ screen: ClientScreen; label: string; icon: Parameters<typeof icon>[0] }> = [
  { screen: "home", label: "Visão geral", icon: "spark" },
  { screen: "play", label: "Jogar", icon: "play" },
  { screen: "collections", label: "Coleções", icon: "collection" },
  { screen: "workshop", label: "Workshop", icon: "workshop" },
  { screen: "lobby", label: "Treino", icon: "command" },
  { screen: "replays", label: "Replays", icon: "replay" },
];

const mobileClientNav: Array<{ screen: ClientScreen; label: string; icon: Parameters<typeof icon>[0] }> = [
  { screen: "home", label: "Início", icon: "spark" },
  { screen: "play", label: "Jogar", icon: "play" },
  { screen: "collections", label: "Coleções", icon: "collection" },
  { screen: "workshop", label: "Workshop", icon: "workshop" },
  { screen: "lobby", label: "Treino", icon: "command" },
  { screen: "replays", label: "Replays", icon: "replay" },
  { screen: "profile", label: "Perfil", icon: "profile" },
];

const DEFAULT_COLLECTION: ClientCollectionRecord = {
  id: DEFAULT_COLLECTION_METADATA.id,
  name: DEFAULT_COLLECTION_METADATA.name,
  version: DEFAULT_COLLECTION_METADATA.version,
  units: DEFAULT_COLLECTION_METADATA.units,
  traits: DEFAULT_COLLECTION_METADATA.traits,
  hash: DEFAULT_COLLECTION_METADATA.hash,
  status: "ready",
};

function mobileClientNavigation(screen: ClientScreen): string {
  const primary = mobileClientNav.filter((item) => item.screen === "home" || item.screen === "play" || item.screen === "collections");
  const secondary = mobileClientNav.filter((item) => item.screen !== "home" && item.screen !== "play" && item.screen !== "collections");
  const secondaryActive = secondary.some((item) => item.screen === screen);
  return `<nav class="client-mobile-nav" aria-label="Navegação móvel do client">${primary.map((item) => {
    const href = hrefForRoute({ name: item.screen });
    const current = item.screen === screen ? ` aria-current="page"` : "";
    return `<a href="${href}" data-route="${href}"${current}>${icon(item.icon)}<span>${item.label}</span></a>`;
  }).join("")}<button class="mobile-more-toggle${secondaryActive ? " is-active" : ""}" type="button" data-mobile-more aria-expanded="false" aria-controls="mobile-secondary-nav">${icon("settings")}<span>Mais</span></button><div class="mobile-secondary-nav" id="mobile-secondary-nav" hidden>${secondary.map((item) => { const href = hrefForRoute({ name: item.screen }); return `<a href="${href}" data-route="${href}"${item.screen === screen ? ` aria-current="page"` : ""}>${icon(item.icon)}<span>${item.label}</span></a>`; }).join("")}</div></nav>`;
}

/** Product shell: permanent navigation plus the route-rendered screen outlet. */
export class AppShell {
  private readonly outlet: HTMLElement;
  private readonly nav: HTMLElement;
  private readonly title: HTMLElement;
  private readonly router: AppRouter;
  private readonly store = new ClientStore();
  private activeRoute: AppRoute;
  private statusMessage = "";
  private activeBundle: PluginBundle | null = null;
  private cleanup: (() => void) | null = null;
  private appState: AppState;
  private importStatus: ImportStatus = initialImportStatus();
  private lastImport: (() => Promise<void>) | null = null;
  private workshopDraft: WorkshopDraft = blankWorkshopDraft();
  private workshopStep: WorkshopStep = "manifest";
  private workshopErrors: WorkshopFieldErrors = {};
  private localMultiplayerClient: LocalMultiplayerClient | null = null;
  private localMultiplayerKey = "";
  private localServerMatchRoom: string | null = null;
  private readonly localServerAssetFiles = new WeakMap<LocalMultiplayerClient, Map<string, Uint8Array>>();
  private serverMatchRequested: ((input: LocalServerInput, client: LocalMultiplayerClient) => void) | null = null;
  private readonly publicConfigStatus: PublicConfigStatus;
  private readonly publicMultiplayerService: PublicMultiplayerService | null;
  private readonly publicAuthReady: Promise<{ authenticated: boolean; error: string | null }>;
  private publicAuthError: string | null = null;
  private publicMatchRequested: ((matchId: string, client: RemoteMatchTransport, spectator: boolean) => void) | null = null;
  private publicMatchClient: RemoteMatchTransport | null = null;
  private publicMatchId: string | null = null;
  private readonly routeRenderer: RouteRendererController;
  private readonly rendererServices: RouteRendererServices;

  constructor(private readonly root: HTMLElement, router = new AppRouter()) {
    this.router = router;
    this.publicConfigStatus = publicMultiplayerConfigFromEnv();
    this.publicMultiplayerService = this.publicConfigStatus.configured
      ? new PublicMultiplayerService(this.publicConfigStatus.config)
      : null;
    this.publicAuthReady = this.publicMultiplayerService
      ? this.publicMultiplayerService.completeLoginFromRedirect()
        .then(() => ({ authenticated: this.publicMultiplayerService?.isAuthenticated() ?? false, error: null }))
        .catch((error: unknown) => {
          this.publicAuthError = error instanceof Error ? error.message : String(error);
          return { authenticated: this.publicMultiplayerService?.isAuthenticated() ?? false, error: this.publicAuthError };
        })
      : Promise.resolve({ authenticated: false, error: null });
    this.routeRenderer = new RouteRendererController();
    this.rendererServices = { renderSurface: (surface, context) => this.renderSurface(surface, context) };
    this.activeRoute = router.current();
    this.appState = this.store.appState();
    const savedWorkshop = this.store.workshopDraft();
    if (savedWorkshop) { this.workshopDraft = savedWorkshop.draft; this.workshopStep = savedWorkshop.step; }
    applySettingsToRoot(this.appState.settings, root.ownerDocument.documentElement);
    root.className = "product-root";
    root.replaceChildren();
    this.nav = document.createElement("div");
    this.title = document.createElement("span");
    this.outlet = document.createElement("main");
    this.outlet.id = "main-content";
    this.outlet.tabIndex = -1;
    this.router.start();
    this.router.subscribe((route) => {
      const changed = serializeRoute(route) !== serializeRoute(this.activeRoute);
      this.activeRoute = route;
      this.render();
      if (changed) this.focusMainContent();
    });
    this.render();
  }

  onMatchRequested(callback: (bundle?: PluginBundle) => void): void {
    this.cleanup?.();
    const listener = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const link = target.closest<HTMLElement>("[data-match-link]");
      if (!link) return;
      event.preventDefault();
      const href = link.dataset.route;
      this.router.go(href ? parseRoute(href) : { name: "match" });
      callback(this.activeBundle ?? undefined);
    };
    this.root.addEventListener("click", listener);
    this.cleanup = () => this.root.removeEventListener("click", listener);
  }

  showMatchFrame(): HTMLElement {
    this.activeRoute = { name: "match" };
    this.render();
    return this.outlet;
  }

  showMatchLoading(message = "Carregando partida..."): HTMLElement {
    const documentRef = this.root.ownerDocument;
    this.activeRoute = { name: "match" };
    this.root.replaceChildren(this.outlet);
    this.outlet.className = "match-outlet match-boot-surface";
    const card = documentRef.createElement("section");
    card.className = "match-boot-card";
    card.setAttribute("aria-live", "polite");
    card.innerHTML = `<span class="match-boot-mark" aria-hidden="true"></span><p class="eyebrow">PARTIDA / PREPARAÇÃO</p><h1>Montando seu campo.</h1><p class="match-boot-message"></p><span class="match-boot-loader" aria-hidden="true"></span>`;
    const messageNode = card.querySelector<HTMLElement>(".match-boot-message");
    if (messageNode) messageNode.textContent = message;
    this.outlet.replaceChildren(card);
    return this.outlet;
  }

  showMatchError(message: string, actions: { retry: () => void; fallback: () => void }): HTMLElement {
    const documentRef = this.root.ownerDocument;
    this.activeRoute = { name: "match" };
    this.root.replaceChildren(this.outlet);
    this.outlet.className = "match-outlet match-boot-surface is-error";
    const card = documentRef.createElement("section");
    card.className = "match-boot-card";
    card.setAttribute("role", "alert");
    const eyebrow = documentRef.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = "PARTIDA / NÃO FOI POSSÍVEL INICIAR";
    const title = documentRef.createElement("h1");
    title.textContent = "A coleção não carregou.";
    const detail = documentRef.createElement("p");
    detail.className = "match-boot-message";
    detail.textContent = message;
    const hint = documentRef.createElement("p");
    hint.className = "match-boot-hint";
    hint.textContent = "Tente novamente ou abra o campo de treino offline para continuar testando o sistema.";
    const controls = documentRef.createElement("div");
    controls.className = "match-boot-actions";
    const retry = documentRef.createElement("button");
    retry.className = "button button-primary";
    retry.type = "button";
    retry.textContent = "Tentar novamente";
    retry.addEventListener("click", actions.retry);
    const fallback = documentRef.createElement("button");
    fallback.className = "button button-quiet";
    fallback.type = "button";
    fallback.textContent = "Usar treino offline";
    fallback.addEventListener("click", actions.fallback);
    controls.append(retry, fallback);
    card.append(eyebrow, title, detail, hint, controls);
    this.outlet.replaceChildren(card);
    return this.outlet;
  }

  currentRoute(): AppRoute { return this.activeRoute; }

  private link(route: AppRoute, label: string, content: string, className = ""): string {
    const href = hrefForRoute(route);
    const current = className.includes("is-active") ? ` aria-current="page"` : "";
    return `<a class="${className}" href="${href}" data-route="${href}"${current}>${content}<span>${label}</span></a>`;
  }

  onServerMatchRequested(callback: (input: LocalServerInput, client: LocalMultiplayerClient) => void): void {
    this.serverMatchRequested = callback;
  }

  onPublicMatchRequested(callback: (matchId: string, client: RemoteMatchTransport, spectator: boolean) => void): void {
    this.publicMatchRequested = callback;
  }

  releaseLocalServerMatch(roomId?: string): void {
    if (roomId && this.localServerMatchRoom !== roomId) return;
    this.localServerMatchRoom = null;
    this.leaveLocalServerRoom();
  }

  releasePublicMatch(matchId?: string): void {
    if (matchId && this.publicMatchId !== matchId) return;
    this.publicMatchId = null;
    this.publicMatchClient?.close();
    this.publicMatchClient = null;
  }

  async reconnectPublicMatch(matchId: string, spectator: boolean): Promise<RemoteMatchTransport> {
    if (!this.publicMultiplayerService) throw new Error("O serviço público não está configurado neste ambiente.");
    if (this.publicMatchId !== matchId) throw new Error("Esta partida pública não está mais ativa nesta sessão.");
    const { engineVersion } = await import("../bridge.ts");
    const client = await this.publicMultiplayerService.connectMatch(matchId, {
      engineVersion: await engineVersion(),
      apiVersion: REPLAY_API_VERSION,
      modHash: DEFAULT_COLLECTION_METADATA.hash,
    }, { spectator });
    if (this.publicMatchId !== matchId) {
      client.close();
      throw new Error("A sessão da partida foi encerrada durante a reconexão.");
    }
    this.publicMatchClient = client;
    return client;
  }

  async completePublicMatch(matchId: string, playerId: number): Promise<void> {
    if (!this.publicMultiplayerService) throw new Error("O serviço público não está configurado neste ambiente.");
    if (!Number.isInteger(playerId) || playerId < 0 || playerId > 7) throw new Error("O assento do jogador público é inválido.");
    const signed = await this.publicMultiplayerService.matchResult(matchId);
    if (!signed.trustedKey) {
      throw new Error("A assinatura do resultado é válida, mas a chave pública ainda não está ancorada neste build.");
    }
    const payload = signed.payload;
    if (payload.rules_version !== "abu-public-8-v1" || payload.content_hash !== null) {
      throw new Error("O resultado usa um conjunto de regras ou conteúdo que este client ainda não reproduz.");
    }
    const bundle = await loadDefaultReference();
    const { prepareBundleForMatch } = await import("../bundle.ts");
    const prepared = await prepareBundleForMatch(bundle);
    const preparedHash = prepared.modHash?.toLowerCase();
    if (!preparedHash || payload.mod_hash.toLowerCase() !== preparedHash) {
      throw new Error("O hash de regras do resultado não corresponde à coleção pública de referência.");
    }
    const { engineVersion, parseMatchSnapshot } = await import("../bridge.ts");
    const currentEngineVersion = await engineVersion();
    if (payload.engine_version !== currentEngineVersion || payload.api_version !== REPLAY_API_VERSION) {
      throw new Error("A versão do motor ou replay do resultado não corresponde a este client.");
    }
    const replay = importReplay(JSON.stringify(payload.replay), {
      modHash: prepared.modHash,
      legacyModId: prepared.manifest.id,
      engineVersion: currentEngineVersion,
      apiVersion: REPLAY_API_VERSION,
    });
    if (replay.match_mode !== "eight_player_public" || replay.final_state_hash !== payload.final_state_hash) {
      throw new Error("O replay não corresponde ao hash final assinado da partida pública.");
    }
    const { reexecuteReplay } = await import("../replay.ts");
    const replayed = await reexecuteReplay(replay, prepared, undefined, currentEngineVersion);
    if (replayed.finalStateHash !== payload.final_state_hash) {
      throw new Error("A reprodução determinística não corresponde ao resultado assinado.");
    }
    const finalSnapshot = parseMatchSnapshot(replayed.match.snapshot_json());
    if (finalSnapshot.phase !== "match_end" || finalSnapshot.players.length !== 8) {
      throw new Error("O replay assinado não terminou uma arena válida de oito jogadores.");
    }
    const winner = finalSnapshot.winner_player;
    const outcome = winner === null ? "draw" : winner === playerId ? "victory" : "defeat";
    const winnerLabel = winner === null ? "Empate" : winner === playerId ? "Você" : `Jogador ${winner + 1}`;
    const replayPayload = JSON.stringify(replay);
    this.store.addReplay({
      id: matchId,
      name: `Arena pública · ${winnerLabel} · chave ${signed.keyId}`,
      collectionId: prepared.manifest.id,
      collectionName: prepared.manifest.name,
      result: outcome,
      round: finalSnapshot.round,
      duration: "Arena pública",
      createdAt: replay.created_at ?? new Date().toISOString(),
      hash: replayed.finalStateHash,
      packHash: preparedHash,
      payload: replayPayload,
      winner: winnerLabel,
      survivors: finalSnapshot.players.filter((player) => player.hp > 0).length,
      replayValidated: true,
    });
    if (!this.store.replayById(matchId)) throw new Error("O replay assinado excede os limites locais de armazenamento.");
  }

  private focusMainContent(): void {
    const target = this.root.querySelector<HTMLElement>("#main-content, #screen-outlet");
    if (!target || this.root.ownerDocument.activeElement === target) return;
    target.focus({ preventScroll: true });
  }

  private render(): void {
    const route = this.activeRoute;
    applyRouteMetadata(this.root.ownerDocument, route);
    applySettingsToRoot(this.appState.settings, this.root.ownerDocument.documentElement);
    this.root.classList.toggle("high-contrast", this.store.preference("highContrast") || this.appState.settings.contrast === "high");
    this.root.classList.toggle("reduced-motion", this.store.preference("reducedMotion") || this.appState.settings.reducedMotion);
    this.routeRenderer.render({ root: this.root, route, state: this.appState, services: this.rendererServices });
    if (route.name !== "public" && route.name !== "docs" && route.name !== "not-found") this.syncActiveCollectionContext();
    this.root.querySelectorAll<HTMLElement>('[data-route^="/app/match"]').forEach((element) => element.setAttribute("data-match-link", ""));
    this.bindLinks();
    this.bindClientActions();
  }

  private renderSurface(surface: RenderSurface, context: RouteRendererContext): RendererCleanup {
    const route = context.route;
    const cleanup = (): void => this.root.replaceChildren();
    if (surface === "match") {
      this.root.replaceChildren(this.outlet);
      this.outlet.className = "match-outlet";
      return cleanup;
    }
    if (surface === "public") {
      renderPublicSite(this.root);
      return cleanup;
    }
    if (surface === "docs") {
      renderDocsScreen(this.root, route.name === "docs" ? route.slug : undefined);
      return cleanup;
    }
    if (surface === "not-found") {
      this.renderNotFoundSurface(route.name === "not-found" ? route.path : "/");
      return cleanup;
    }
    if (surface === "collections") {
      if (route.name === "collections" || route.name === "collection") this.renderTask4Screen(route);
      return cleanup;
    }
    if (surface === "workshop") {
      if (route.name === "workshop") this.renderTask4Screen(route);
      return cleanup;
    }
    if (surface === "lobby") {
      const lobbyCleanup = this.renderLobbyScreen();
      return () => {
        lobbyCleanup?.();
        if (!this.localServerMatchRoom) {
          this.localMultiplayerClient?.close();
          this.localMultiplayerClient = null;
          this.localMultiplayerKey = "";
        }
        if (!this.publicMatchId) {
          this.publicMatchClient?.close();
          this.publicMatchClient = null;
        }
        cleanup();
      };
    }
    if (surface === "replay") {
      if (route.name === "replay") this.renderReplayDetailScreen(route.id);
      return cleanup;
    }
    if (surface === "result") {
      if (route.name === "result") this.renderResultScreen(route.id);
      return cleanup;
    }
    if (route.name === "home" || route.name === "onboarding" || route.name === "profile" || route.name === "settings") {
      this.renderTask3Screen(route.name);
      return cleanup;
    }
    if (route.name !== "play" && route.name !== "replays") return cleanup;
    const screen = route.name;
    this.renderClient(screen);
    if (screen === "play" || screen === "replays") {
      const outlet = this.root.querySelector<HTMLElement>(".client-content");
      if (outlet) outlet.innerHTML = this.clientContent(screen);
    }
    return cleanup;
  }

  private persistTask3(): void {
    this.store.updateAppState(this.appState);
    this.appState = this.store.appState();
    applySettingsToRoot(this.appState.settings, this.root.ownerDocument.documentElement);
  }

  /** Task 3 screens render through focused DOM renderers backed by versioned persistence. */
  private renderTask3Screen(screen: "home" | "onboarding" | "profile" | "settings"): void {
    this.root.className = "product-root client-root";
    this.root.innerHTML = `<div class="client-frame"><aside class="client-sidebar"><a class="wordmark client-wordmark" href="/app" data-route="/app" aria-label="ABU — Auto Battler Universe, início"><span class="wordmark-mark" aria-hidden="true"></span><span>ABU</span></a><nav class="client-nav" aria-label="Navegação do client">${clientNav.map((item) => this.link({ name: item.screen }, item.label, icon(item.icon), item.screen === screen ? "is-active" : "")).join("")}</nav>${mobileClientNavigation(screen)}</aside><div class="client-body"><header class="client-header"><div><span class="client-kicker">CLIENT / ${screen.toUpperCase()}</span><h1>${this.clientTitle(screen)}</h1></div></header><main class="client-content" id="main-content" tabindex="-1"><div id="task3-outlet"></div></main></div></div>`;
    const outlet = this.root.querySelector<HTMLElement>("#task3-outlet");
    if (!outlet) return;
    const visibleState = this.visibleAppState();
    if (screen === "home") {
      const checkpoint = this.store.inProgressMatch();
      const dashboardState = checkpoint ? {
        ...visibleState,
        recentMatches: [{ id: checkpoint.id, modHash: checkpoint.collectionHash, result: "unfinished" as const, updatedAt: checkpoint.updatedAt }],
      } : visibleState;
      renderClientHome(outlet, dashboardState, {
        onChooseCollection: () => this.router.go({ name: "collections" }),
        onCreateCollection: () => this.router.go({ name: "workshop" }),
        onContinueMatch: (id) => this.router.go({ name: "match", id }),
        onOpenReplays: () => this.router.go({ name: "replays" }),
      });
    } else if (screen === "onboarding") {
      renderOnboarding(outlet, {
        state: visibleState,
        collections: visibleState.collections.map((c) => ({ modHash: c.modHash, name: c.name })),
        onComplete: (draft) => {
          this.appState = {
            ...visibleState,
            profile: { ...this.appState.profile, displayName: draft.displayName },
            settings: {
              ...this.appState.settings,
              scale: draft.scale,
              contrast: draft.highContrast ? "high" : "default",
              reducedMotion: draft.reducedMotion,
            },
            selectedCollectionHash: draft.collectionHash || this.appState.selectedCollectionHash,
            onboardingCompleted: true,
          };
          this.persistTask3();
          this.router.go({ name: "home" });
        },
      });
    } else if (screen === "profile") {
      renderProfile(outlet, this.appState, {
        onSaveDisplayName: (displayName) => {
          this.appState = { ...this.appState, profile: { ...this.appState.profile, displayName } };
          this.persistTask3();
          this.render();
        },
        onReset: () => {
          this.store.clearLocalData();
          this.appState = this.store.appState();
          this.render();
        },
      });
    } else {
      renderSettings(outlet, this.appState, {
        onUpdate: (settings) => {
          this.appState = { ...this.appState, settings };
          this.persistTask3();
        },
        onReset: () => {
          this.store.clearLocalData();
          this.appState = this.store.appState();
          this.render();
        },
        onRequestReset: () => this.openResetDialog(),
      });
    }
  }

  private renderNotFoundSurface(path: string): void {
    this.root.className = "product-root public-root not-found-root";
    this.root.innerHTML = `<main class="empty-state" id="main-content" tabindex="-1"><span class="empty-state-mark">404</span><p class="eyebrow">ROTA NÃO ENCONTRADA</p><h1>Esse caminho ainda não existe.</h1><p>O client continua intacto. Volte para o início ou abra sua biblioteca.</p><div class="hero-actions"><a class="button button-primary" href="/" data-route="/">Voltar ao início ${icon("arrow")}</a><a class="text-link" href="/app" data-route="/app">Abrir client ${icon("arrow")}</a></div><small class="empty-state-path">${escapeHtml(path)}</small></main>`;
  }

  private persistWorkshopDraft(): void {
    this.store.setWorkshopDraft({ draft: structuredClone(this.workshopDraft), step: this.workshopStep });
  }

  private openResetDialog(): void {
    showDialog(this.root, {
      title: "Apagar dados locais?",
      message: "Isso remove seu perfil, coleções e histórico deste navegador.",
      confirmLabel: "Apagar dados",
      cancelLabel: "Manter dados",
      onConfirm: () => {
        this.store.clearLocalData();
        this.appState = this.store.appState();
        this.render();
      },
    });
  }

  private syncActiveCollectionContext(): void {
    const collection = this.clientCollections()[0];
    const name = collection?.name ?? "Nenhuma coleção";
    const strong = this.root.querySelector<HTMLElement>(".client-context strong");
    const small = this.root.querySelector<HTMLElement>(".client-context small");
    if (strong) strong.textContent = name;
    if (small) small.textContent = collection ? `coleção ativa · ${collection.version}` : "adicione um pack no Workshop";
  }

  private activeCollection(): ClientCollectionRecord {
    const collections = this.clientCollections();
    return collections.find((entry) => entry.hash === this.appState.selectedCollectionHash) ?? collections[0] ?? DEFAULT_COLLECTION;
  }

  private visibleAppState(): AppState {
    return withBundledCollection(this.appState);
  }

  private clientCollections(): ClientCollectionRecord[] {
    return this.visibleAppState().collections.map((entry) => ({
      id: entry.modHash,
      name: entry.name,
      version: entry.version,
      units: entry.unitCount,
      traits: entry.traitCount,
      hash: entry.modHash,
      status: entry.source === "builtin" ? "ready" : "draft",
    }));
  }

  /** Task 4: library, detail and Workshop render through focused DOM screens. */
  private renderTask4Screen(route: { name: "collections" } | { name: "workshop" } | { name: "collection"; id: string }): void {
    this.renderClient(route.name === "collection" ? "collections" : route.name);
    const mount = this.root.querySelector<HTMLElement>(".client-content");
    if (!mount) return;
    if (route.name === "collections") {
      renderCollections(mount, {
        records: this.visibleAppState().collections,
        status: this.importStatus,
        onImportFile: (file) => void this.importFile(file),
        onImportUrl: (url) => void this.importUrl(url),
          onOpen: (modHash) => this.router.go({ name: "collection", id: modHash }),
        onFavorite: (modHash) => {
          this.appState = toggleCollectionFavorite(this.appState, modHash);
          this.persistTask3();
          this.render();
        },
        onRetry: () => void this.lastImport?.(),
      });
    } else if (route.name === "workshop") {
      renderWorkshop(mount, {
        draft: this.workshopDraft,
        step: this.workshopStep,
        errors: this.workshopErrors,
        actions: {
          onStepChange: (step) => {
            this.workshopStep = step;
            this.workshopErrors = validateWorkshopDraft(this.workshopDraft);
            this.persistWorkshopDraft();
            this.render();
          },
          onValidate: (draft) => {
            this.workshopDraft = draft;
            this.workshopErrors = validateWorkshopDraft(draft);
            this.persistWorkshopDraft();
            this.render();
          },
          onExport: (draft) => void this.exportWorkshopDraft(draft),
          onInstall: (bundle) => {
            void this.saveBundle(bundle, "created")
              .then(() => { this.workshopDraft = blankWorkshopDraft(); this.workshopStep = "manifest"; this.store.setWorkshopDraft(null); this.router.go({ name: "collections" }); })
              .catch((error: unknown) => {
                this.importStatus = { phase: importPhaseForError(error), message: error instanceof Error ? error.message : String(error) };
                this.render();
              });
          },
          onInstallError: (error) => {
            this.workshopErrors = workshopValidationErrors(error.message);
            this.render();
          },
        },
      });
    } else {
      this.renderTask4Collection(mount, route.id);
    }
    this.bindLinks();
  }

  private renderTask4Collection(mount: HTMLElement, id: string): void {
    const record = this.visibleAppState().collections.find((entry) => entry.modHash === id);
    const documentRef = this.root.ownerDocument;
    if (!record) {
      mount.replaceChildren();
      const empty = documentRef.createElement("section");
      empty.className = "empty-state compact";
      const title = documentRef.createElement("h2");
      title.textContent = "Não encontramos esse pack.";
      const back = documentRef.createElement("a");
      back.className = "button button-primary";
      back.setAttribute("href", "/app/collections");
      back.setAttribute("data-route", "/app/collections");
      back.textContent = "Voltar para coleções";
      empty.append(title, back);
      mount.appendChild(empty);
      this.bindLinks();
      return;
    }
    mount.replaceChildren();
    const loading = documentRef.createElement("p");
    loading.className = "import-skeleton";
    loading.setAttribute("role", "status");
    loading.setAttribute("aria-live", "polite");
    loading.textContent = "Carregando coleção…";
    mount.appendChild(loading);
    void (record.modHash === DEFAULT_COLLECTION_METADATA.hash ? loadDefaultReference() : loadBundleFromCache(record.modHash))
      .then((bundle) => {
        if (this.activeRoute.name !== "collection" || this.activeRoute.id !== id) return;
        const outlet = this.root.querySelector<HTMLElement>(".client-content");
        if (!outlet) return;
        renderCollectionDetail(outlet, bundle, {
          onBack: () => this.router.go({ name: "collections" }),
          onPlay: (modHash) => {
            this.store.selectCollection(modHash);
            this.appState = this.store.appState();
            this.router.go({ name: "match" });
          },
          onShare: (url) => {
            try { void navigator.clipboard?.writeText(new URL(url, window.location.origin).href); } catch { /* visible state remains local */ }
          },
          onReport: () => {
            // Reports are deliberately session-local until a moderated service exists.
            this.statusMessage = "Reporte local recebido para revisão.";
          },
        }, sessionCollectionMetadata(record.modHash));
        this.bindLinks();
      })
      .catch((error: unknown) => {
        if (this.activeRoute.name !== "collection" || this.activeRoute.id !== id) return;
        const outlet = this.root.querySelector<HTMLElement>(".client-content");
        if (!outlet) return;
        outlet.replaceChildren();
        const message = documentRef.createElement("p");
        message.setAttribute("role", "alert");
        message.textContent = error instanceof Error ? error.message : String(error);
        const retry = documentRef.createElement("button");
        retry.type = "button";
        retry.className = "button button-secondary";
        retry.textContent = "Tentar novamente";
        retry.addEventListener("click", () => this.render());
        outlet.append(message, retry);
      });
  }

  private async exportWorkshopDraft(draft: WorkshopDraft): Promise<void> {
    try {
      const bundle = await buildWorkshopBundle(draft);
      await this.saveBundle(bundle, "created");
      this.workshopDraft = blankWorkshopDraft();
      this.store.setWorkshopDraft(null);
      this.workshopErrors = {};
      this.importStatus = { phase: "success", message: `Coleção “${bundle.manifest.name}” criada e instalada.` };
      this.router.go({ name: "collections" });
    } catch (error) {
      this.workshopErrors = workshopValidationErrors(error instanceof Error ? error.message : String(error));
      this.render();
    }
  }

  private renderCollection(id: string): void {
    const collection = this.store.collections().find((entry) => entry.id === id);
    this.root.className = "product-root client-root";
    this.root.innerHTML = `<div class="client-frame"><aside class="client-sidebar"><a class="wordmark client-wordmark" href="/app" data-route="/app" aria-label="ABU — Auto Battler Universe, início"><span class="wordmark-mark" aria-hidden="true"></span><span>ABU</span></a><nav class="client-nav" aria-label="Navegação do client">${clientNav.map((item) => this.link({ name: item.screen }, item.label, icon(item.icon))).join("")}</nav>${mobileClientNavigation("collections")}</aside><div class="client-body"><header class="client-header"><div><span class="client-kicker">BIBLIOTECA / COLEÇÃO</span><h1>${escapeHtml(collection?.name ?? "Coleção não encontrada")}</h1></div><div class="client-header-actions"><a class="button button-primary button-small" href="/app/match" data-match-link>Jogar agora ${icon("play")}</a></div></header><main class="client-content" id="main-content" tabindex="-1">${collection ? `<section class="collection-detail-hero"><div class="collection-art art-leaf collection-detail-art"><span>${escapeHtml(collection.name.split(/\\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase())}</span></div><div><p class="eyebrow">PACK PRONTO PARA PARTIDA</p><h2>${escapeHtml(collection.name)}</h2><p>Uma coleção modular validada pelo contrato do sistema. Os dados e o motor continuam separados.</p><div class="hero-actions"><a class="button button-primary" href="/app/match" data-match-link>Montar campo ${icon("play")}</a><a class="text-link" href="/app/workshop" data-route="/app/workshop">Abrir no Workshop ${icon("arrow")}</a></div></div></section><section class="detail-metrics"><div><strong>${collection.units}</strong><span>unidades</span></div><div><strong>${collection.traits}</strong><span>traços</span></div><div><strong>${escapeHtml(collection.version)}</strong><span>versão</span></div><div><strong>${escapeHtml(collection.hash)}</strong><span>hash local</span></div></section>` : `<section class="empty-state compact"><p class="eyebrow">COLEÇÃO</p><h2>Não encontramos esse pack.</h2><a class="button button-primary" href="/app/collections" data-route="/app/collections">Ver coleções ${icon("arrow")}</a></section>`}</main></div></div>`;
  }

  private renderClient(screen: ClientScreen): void {
    const collection = this.activeCollection();
    const profile = this.store.profile();
    const initials = collection.name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();
    this.root.className = "product-root client-root";
    this.root.innerHTML = `<div class="client-frame"><aside class="client-sidebar"><a class="wordmark client-wordmark" href="/app" data-route="/app" aria-label="ABU — Auto Battler Universe, início"><span class="wordmark-mark" aria-hidden="true"></span><span>ABU</span></a><div class="client-context"><span class="context-avatar">${escapeHtml(initials || "--")}</span><div><strong>${escapeHtml(collection.name)}</strong><small>coleção ativa · ${escapeHtml(collection.version)}</small></div><span class="live-dot"></span></div><nav class="client-nav" aria-label="Navegação do client">${clientNav.map((item) => this.link({ name: item.screen }, item.label, icon(item.icon), item.screen === screen ? "is-active" : "")).join("")}</nav>${mobileClientNavigation(screen)}<div class="sidebar-bottom">${this.link({ name: "docs", slug: "getting-started" }, "Documentação", icon("book"))}${this.link({ name: "settings" }, "Configurações", icon("settings"))}<a class="profile-chip" href="/app/profile" data-route="/app/profile"><span class="profile-avatar">${escapeHtml(profile.displayName.slice(0, 1).toUpperCase())}</span><span><strong>${escapeHtml(profile.displayName)}</strong><small>perfil local</small></span>${icon("arrow")}</a></div></aside><div class="client-body"><header class="client-header"><div><span class="client-kicker">CLIENT / ${screen.toUpperCase()}</span><h1>${this.clientTitle(screen)}</h1></div><div class="client-header-actions"><span class="sync-status"><span class="live-dot"></span> Tudo salvo localmente</span><a class="button button-primary button-small" href="/app/match" data-match-link>Jogar agora ${icon("play")}</a></div></header><main class="client-content" id="main-content" tabindex="-1"></main></div></div>`;
  }

  private renderLobbyScreen(): (() => void) | void {
    this.renderClient("lobby");
    const mount = this.root.querySelector<HTMLElement>(".client-content");
    if (!mount) return;
    return renderLobby(mount, this.clientCollections(), this.visibleAppState().selectedCollectionHash, {
      onStart: ({ matchId, collectionHash }) => {
        this.store.selectCollection(collectionHash);
        this.appState = this.store.appState();
        this.router.go({ name: "match", id: matchId });
      },
      onOpenWorkshop: () => this.router.go({ name: "workshop" }),
      onCreateServerRoom: (input) => this.createLocalServerRoom(input),
      onConnectServerRoom: (input, handlers) => this.connectLocalServerRoom(input, handlers),
      onLeaveServerRoom: () => this.leaveLocalServerRoom(),
      onResyncServerRoom: (roomId, afterServerSeq) => this.resyncLocalServerRoom(roomId, afterServerSeq),
      onOpenServerMatch: (input) => {
        if (!this.localMultiplayerClient) return;
        this.localServerMatchRoom = input.roomId;
        const assetFiles = this.localServerAssetFiles.get(this.localMultiplayerClient);
        this.serverMatchRequested?.(assetFiles ? { ...input, assetFiles } : input, this.localMultiplayerClient);
      },
      publicConfigured: this.publicConfigStatus.configured,
      publicStatusMessage: this.publicAuthError
        ?? (this.publicConfigStatus.configured
          ? "Login seguro por OIDC. Partidas públicas usam a coleção de referência e exigem oito contas conectadas."
          : this.publicConfigStatus.reason),
      publicAuthenticated: this.publicMultiplayerService?.isAuthenticated() ?? false,
      publicAuthReady: this.publicAuthReady,
      onPublicLogin: () => this.publicMultiplayerService
        ? this.publicMultiplayerService.beginLogin()
        : Promise.reject(new Error(this.publicConfigStatus.configured ? "O login público não está disponível." : this.publicConfigStatus.reason)),
      onPublicLogout: () => this.publicMultiplayerService?.logout(),
      onPublicQueueStatus: () => this.publicMultiplayerService
        ? this.publicMultiplayerService.queueStatus()
        : Promise.reject(new Error("O serviço público ainda não está configurado.")),
      onPublicJoinQueue: () => this.publicMultiplayerService
        ? this.publicMultiplayerService.joinQueue()
        : Promise.reject(new Error("O serviço público ainda não está configurado.")),
      onPublicLeaveQueue: () => this.publicMultiplayerService
        ? this.publicMultiplayerService.leaveQueue()
        : Promise.resolve(),
      onPublicConnectMatch: async (matchId, spectator, handlers) => {
        if (!this.publicMultiplayerService) throw new Error(this.publicConfigStatus.configured ? "O serviço público não está disponível." : this.publicConfigStatus.reason);
        const { engineVersion } = await import("../bridge.ts");
        return this.publicMultiplayerService.connectMatch(matchId, {
          engineVersion: await engineVersion(),
          apiVersion: REPLAY_API_VERSION,
          modHash: DEFAULT_COLLECTION_METADATA.hash,
        }, { spectator, handlers });
      },
      onOpenPublicMatch: (matchId, client, spectator) => {
        this.publicMatchClient = client;
        this.publicMatchId = matchId;
        this.publicMatchRequested?.(matchId, client, spectator);
      },
    });
  }

  private async localClient(input: LocalServerInput, handlers: LocalClientHandlers = {}): Promise<LocalMultiplayerClient> {
    const key = `${input.baseUrl}|${input.identity}|${input.collectionHash}`;
    if (this.localMultiplayerClient && this.localMultiplayerKey === key && Object.keys(handlers).length === 0) return this.localMultiplayerClient;
    if (this.localMultiplayerClient) {
      this.localServerAssetFiles.delete(this.localMultiplayerClient);
      this.localMultiplayerClient.close();
    }
    const { engineVersion } = await import("../bridge.ts");
    const client = new LocalMultiplayerClient({
      baseUrl: input.baseUrl,
      identity: input.identity,
      engineVersion: await engineVersion(),
      apiVersion: REPLAY_API_VERSION,
      modHash: input.collectionHash,
    }, handlers);
    this.localMultiplayerClient = client;
    this.localMultiplayerKey = key;
    return client;
  }

  private async createLocalServerRoom(input: LocalServerInput) {
    const client = await this.localClient(input);
    const bundle = input.collectionHash === DEFAULT_COLLECTION_METADATA.hash
      ? await loadDefaultReference()
      : await loadBundleFromCache(input.collectionHash);
    const semanticHash = bundle.modHash?.toLowerCase() ?? input.collectionHash.toLowerCase();
    const contentHash = sessionCollectionMetadata(semanticHash)?.contentHash;
    const contentRecord = await getCachedContentRecord(contentHash ?? semanticHash);
    if (contentRecord?.semanticHash === semanticHash && contentRecord.bundle.modHash?.toLowerCase() === semanticHash) {
      return client.createRoom(input.opponentId, {
        bundle: contentRecord.bundle,
        contentHash: contentRecord.contentHash,
        packFiles: contentRecord.files,
      });
    }
    return client.createRoom(input.opponentId, bundle);
  }

  private async connectLocalServerRoom(input: LocalServerInput, handlers: LocalClientHandlers): Promise<string> {
    // Discovery is intentionally allowed without a local pack. The second
    // player can receive, validate and install the room's data-only bundle.
    const discoveryClient = await this.localClient({ ...input, collectionHash: "" }, handlers);
    const room = await discoveryClient.getRoom(input.roomId);
    const roomHash = room.modHash.toLowerCase();
    const selectedHash = input.collectionHash.toLowerCase();
    let bundle: PluginBundle;
    let assetFiles: Map<string, Uint8Array> | undefined;
    const hasContentHash = room.contentHash !== undefined;
    const hasPackFiles = room.packFiles !== undefined;
    if (hasContentHash !== hasPackFiles) {
      throw new Error("O servidor enviou um envelope de arquivos incompleto; a sala não foi conectada.");
    }
    if (hasContentHash && hasPackFiles) {
      const validated = await loadBundleFromPackFiles(room.packFiles!, room.contentHash!, roomHash);
      bundle = validated.bundle;
      assetFiles = validated.files;
      await installValidatedCollection(bundle, "server", this.store);
      await cacheValidatedPackFiles(validated);
    } else if (room.bundle !== undefined) {
      try {
        const localBundle = roomHash === DEFAULT_COLLECTION_METADATA.hash
          ? await loadDefaultReference()
          : await loadBundleFromCache(roomHash);
        bundle = await validateBundle(localBundle, roomHash);
      } catch {
        bundle = await validateBundle(room.bundle, roomHash);
        await installValidatedCollection(bundle, "server", this.store);
      }
    } else if (selectedHash === roomHash) {
      try {
        bundle = roomHash === DEFAULT_COLLECTION_METADATA.hash
          ? await loadDefaultReference()
          : await loadBundleFromCache(roomHash);
      } catch {
        throw new Error("O pack da sala não está instalado e a sala não forneceu um bundle para download.");
      }
    } else {
      throw new Error(`Esta sala usa o pack ${roomHash.slice(0, 8)}…${roomHash.slice(-4)}. O servidor não enviou o bundle para download.`);
    }
    if (bundle.modHash?.toLowerCase() !== roomHash) throw new Error("O hash do bundle recebido não coincide com o hash da sala.");
    input.collectionHash = roomHash;
    this.store.selectCollection(roomHash);
    this.appState = this.store.appState();
    this.activeBundle = bundle;
    const matchInput: LocalServerInput = { ...input, collectionHash: roomHash, ...(assetFiles ? { assetFiles } : {}) };
    const client = await this.localClient(matchInput, handlers);
    if (assetFiles) this.localServerAssetFiles.set(client, assetFiles);
    client.connect(input.roomId);
    return roomHash;
  }

  private leaveLocalServerRoom(): void {
    if (this.localMultiplayerClient) this.localServerAssetFiles.delete(this.localMultiplayerClient);
    this.localMultiplayerClient?.close();
  }

  private resyncLocalServerRoom(roomId: string, afterServerSeq: number): void {
    try { this.localMultiplayerClient?.resync(roomId, afterServerSeq); } catch (error) { console.warn("[local-multiplayer] resync failed", error); }
  }

  private renderReplayDetailScreen(id: string): void {
    this.renderClient("replays");
    const mount = this.root.querySelector<HTMLElement>(".client-content");
    if (!mount) return;
    renderReplayDetail(mount, resolveReplayDetail(id, this.store.replays(), this.store.collections()), {
      onReplay: (replayId) => this.router.go({ name: "match", id: replayId }),
      onReview: (replayId) => this.router.go({ name: "replay", id: replayId }),
      onInstallPack: () => this.router.go({ name: "workshop" }),
      onBack: () => this.router.go({ name: "replays" }),
    });
  }

  private renderResultScreen(id: string): void {
    this.renderClient("replays");
    const headerKicker = this.root.querySelector<HTMLElement>(".client-kicker");
    const headerTitle = this.root.querySelector<HTMLElement>(".client-header h1");
    if (headerKicker) headerKicker.textContent = "CLIENT / RESULTADO";
    if (headerTitle) headerTitle.textContent = "Resultado";
    const mount = this.root.querySelector<HTMLElement>(".client-content");
    if (!mount) return;
    this.store.refresh();
    const replay = this.store.replayById(id);
    renderResult(mount, replay ? resultFromReplay(replay) : undefined, {
      onReview: (replayId) => this.router.go({ name: "replay", id: replayId }),
      onReplay: (replayId) => this.router.go({ name: "match", id: replayId }),
      onBack: () => this.router.go({ name: "replays" }),
    });
  }

  private localizeActiveCollection(): void {
    const walker = this.root.ownerDocument.createNodeIterator(this.root, 4);
    let node: Node | null = walker.nextNode();
    while (node) {
      if (node.textContent) node.textContent = node.textContent
        .replaceAll("Continuar partida", "Nova partida")
        .replaceAll("Você tem uma coleção ativa e três replays para revisar.", "Sua coleção ativa está pronta para uma nova partida.")
        .replaceAll("12 unidades · 4 traços", "12 unidades · 7 traços")
        .replaceAll("8F2A…91C", "66CC…F0D3")
        .replaceAll("Leaf vs. Shadow", "Nenhum replay salvo")
        .replaceAll("Vitória · Round 06", "Nenhuma partida concluída")
        .replaceAll("04:32", "—")
        .replaceAll("ÚLTIMO REPLAY", "HISTÓRICO")
        .replaceAll("Rever", "Ver histórico")
        .replaceAll("Replay compartilhado", "Motor validado")
        .replaceAll("há 4 dias", "agora");
      if (node.textContent?.trim() === "03") node.textContent = "00";
      node = walker.nextNode();
    }
    const collection = this.store.collections()[0];
    const profile = this.store.profile();
    const checkpoint = this.store.inProgressMatch();
    const collectionName = collection?.name ?? "Nenhuma coleção";
    const collectionVersion = collection?.version ?? "—";
    const initials = collectionName.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();
    const contextAvatar = this.root.querySelector<HTMLElement>(".context-avatar");
    const contextName = this.root.querySelector<HTMLElement>(".client-context strong");
    const contextMeta = this.root.querySelector<HTMLElement>(".client-context small");
    const profileAvatar = this.root.querySelector<HTMLElement>(".profile-chip .profile-avatar");
    const profileName = this.root.querySelector<HTMLElement>(".profile-chip strong");
    const primary = this.root.querySelector<HTMLAnchorElement>(".client-header-actions [data-match-link]");
    if (contextAvatar) contextAvatar.textContent = initials || "--";
    if (contextName) contextName.textContent = collectionName;
    if (contextMeta) contextMeta.textContent = `coleção ativa · ${collectionVersion}`;
    if (profileAvatar) profileAvatar.textContent = profile.displayName.slice(0, 1).toUpperCase();
    if (profileName) profileName.textContent = profile.displayName;
    if (primary) {
      primary.href = checkpoint ? `/app/match/${encodeURIComponent(checkpoint.id)}` : "/app/match";
      primary.textContent = checkpoint ? "Retomar partida" : "Jogar agora";
    }
  }

  private clientTitle(screen: ClientScreen): string { return ({ home: "Visão geral", onboarding: "Primeiros passos", play: "Escolha seu próximo jogo", collections: "Suas coleções", workshop: "Workshop", lobby: "Treino local", replays: "Replays", profile: "Seu perfil", settings: "Configurações" } as Record<ClientScreen, string>)[screen] ?? screen; }

  /** Legacy compatibility renderer retained only for the two simple routes. */
  private clientContent(screen: string): string {
    if (screen === "replays") {
      const records = this.store.replays();
      const rows = records.map((replay) => `<a class="table-row" href="/app/replays/${encodeURIComponent(replay.id)}" data-route="/app/replays/${encodeURIComponent(replay.id)}"><span><i class="replay-thumb">✦</i><strong>${escapeHtml(replay.name)}</strong></span><span>${escapeHtml(replay.collectionName)}</span><span class="result-${replayResultClass(replay.result)}">${replayResultLabel(replay.result)}</span><span>${escapeHtml(replay.duration)}</span><span>${icon("arrow")}</span></a>`).join("");
      return `<section class="section-intro"><div><p class="eyebrow">HISTÓRICO DETERMINÍSTICO</p><h2>Reveja decisões.<br><em>Não só resultados.</em></h2></div><div class="replay-import"><button class="button button-quiet" id="choose-replay" type="button">Importar replay ${icon("arrow")}</button><input id="replay-file" type="file" accept="application/json,.json" hidden><p class="workshop-status" role="status" aria-live="polite">${escapeHtml(this.statusMessage)}</p></div></section>${records.length ? `<section class="replay-table"><div class="table-head"><span>PARTIDA</span><span>COLEÇÃO</span><span>RESULTADO</span><span>DURAÇÃO</span><span></span></div>${rows}</section>` : `<section class="empty-state compact"><span class="empty-state-mark">REPLAY / 00</span><h2>Seu histórico começa no primeiro combate.</h2><p>Exporte ou importe uma partida para comparar decisões e compartilhar um resultado reproduzível.</p><a class="button button-primary" href="/app/match" data-match-link>Jogar agora ${icon("play")}</a></section>`}`;
    }
    if (screen === "collections") return `<section class="section-intro"><div><p class="eyebrow">BIBLIOTECA LOCAL</p><h2>O universo começa<br><em>com os seus dados.</em></h2></div><a class="button button-primary" href="/app/workshop" data-route="/app/workshop">Adicionar coleção ${icon("plus")}</a></section><section class="collection-grid">${this.store.collections().map((collection, index) => `<article class="collection-card${index === 0 ? " active" : ""}"><div class="collection-art art-leaf"><span>${escapeHtml(collection.name.split(/\\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase())}</span></div><div class="collection-card-body"><span class="tag tag-green">${index === 0 ? "ATIVA" : "PRONTA"}</span><h3>${escapeHtml(collection.name)}</h3><p>${collection.units} unidades · ${collection.traits} traços</p><div><small>v${escapeHtml(collection.version)} · ${escapeHtml(collection.hash)}</small><a href="/app/collections/${encodeURIComponent(collection.id)}" data-route="/app/collections/${encodeURIComponent(collection.id)}">Abrir ${icon("arrow")}</a></div></div></article>`).join("")}<article class="collection-card collection-empty"><span>${icon("plus")}</span><h3>Crie sua coleção</h3><p>Importe um pack ou comece pelo schema.</p><a href="/app/workshop" data-route="/app/workshop">Abrir Workshop ${icon("arrow")}</a></article></section>`;
    if (screen === "profile") { const profile = this.store.profile(); return `<section class="profile-hero"><span class="profile-large">${escapeHtml(profile.displayName.slice(0, 1).toUpperCase())}</span><div><p class="eyebrow">PERFIL LOCAL</p><h2>${escapeHtml(profile.displayName)}</h2><p>${escapeHtml(profile.handle)} · entrou em ${escapeHtml(profile.createdAt.slice(0, 4))}</p></div><button class="button button-quiet" type="button">Editar perfil</button></section><section class="profile-stats"><div><strong>${this.store.collections().reduce((sum, collection) => sum + collection.units, 0)}</strong><span>unidades disponíveis</span></div><div><strong>${String(this.store.replays().length).padStart(2, "0")}</strong><span>replays salvos</span></div><div><strong>${String(this.store.collections().length).padStart(2, "0")}</strong><span>coleções locais</span></div></section>`; }
    if (screen === "play") return `<section class="play-hero"><div><p class="eyebrow">MODOS DISPONÍVEIS</p><h2>Escolha como<br><em>quer jogar hoje.</em></h2></div><p>Uma entrada simples para treinar ou explorar coleções locais.</p></section><section class="mode-grid"><a class="mode-card mode-featured" href="/app/match" data-match-link><span class="mode-number">01</span><span class="mode-icon">${icon("play")}</span><h3>Partida rápida</h3><p>Entre com ${escapeHtml(this.store.collections()[0]?.name ?? "a coleção padrão")} e monte sua composição.</p><span class="mode-link">Começar ${icon("arrow")}</span></a><a class="mode-card" href="/app/lobby" data-route="/app/lobby"><span class="mode-number">02</span><span class="mode-icon">${icon("command")}</span><h3>Treino local</h3><p>Escolha um pack, jogadores locais, bots e uma seed determinística.</p><span class="mode-link">Configurar partida ${icon("arrow")}</span></a><a class="mode-card" href="/app/collections" data-route="/app/collections"><span class="mode-number">03</span><span class="mode-icon">${icon("collection")}</span><h3>Explorar coleções</h3><p>Descubra novos universos e adicione um pack ao seu client.</p><span class="mode-link">Explorar ${icon("arrow")}</span></a></section>`;
    if (screen === "home") {
      const collection = this.store.collections()[0];
      const replays = this.store.replays();
      const recent = this.store.recentMatch();
      const profile = this.store.profile();
      const playLabel = recent ? "Retomar preparação" : "Começar uma partida";
      const replayCard = replays[0] ? `<h3>${escapeHtml(replays[0].name)}</h3><p class="muted">${replays[0].result === "victory" ? "Vitória" : "Resultado salvo"} · Round ${replays[0].round}</p><div class="stat-line"><strong>${escapeHtml(replays[0].duration)}</strong><a href="/app/replays" data-route="/app/replays">Abrir ${icon("arrow")}</a></div>` : `<h3>Nenhum replay ainda</h3><p class="muted">Seu primeiro combate aparecerá aqui.</p><div class="stat-line"><strong>—</strong><a href="/docs/replays" data-route="/docs/replays">Como funciona ${icon("arrow")}</a></div>`;
      return `<section class="welcome-row"><div><p class="eyebrow">BEM-VINDO, ${escapeHtml(profile.displayName.toUpperCase())}</p><h2>Pronto para experimentar<br><em>uma nova composição?</em></h2><p>${recent ? "Sua partida local está pronta para ser retomada." : "Escolha um pack e monte seu primeiro campo."}</p><div class="hero-actions"><a class="button button-primary" href="/app/match" data-match-link>${playLabel} ${icon("arrow")}</a><a class="text-link" href="/app/onboarding" data-route="/app/onboarding">Ver primeiros passos ${icon("arrow")}</a></div></div><div class="home-orbit"><span class="orbit-ring"></span><span class="orbit-core">✦</span><span class="orbit-label orbit-label-a">PACK<br><strong>${String(this.store.collections().length).padStart(2, "0")}</strong></span><span class="orbit-label orbit-label-b">REPLAYS<br><strong>${String(replays.length).padStart(2, "0")}</strong></span></div></section><section class="dashboard-grid"><div class="dashboard-card card-wide"><div class="card-heading"><div><span class="eyebrow">COLEÇÃO ATIVA</span><h3>${escapeHtml(collection?.name ?? "Nenhuma coleção")}</h3></div><span class="tag tag-green">${collection ? "PRONTA" : "VAZIA"}</span></div><div class="collection-preview"><div class="collection-mark">${escapeHtml((collection?.name ?? "--").split(/\\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase())}</div><div><strong>${collection?.units ?? 0} unidades · ${collection?.traits ?? 0} traços</strong><small>${collection ? `v${escapeHtml(collection.version)} · hash ${escapeHtml(collection.hash)}` : "Importe ou crie um pack no Workshop."}</small></div><a href="${collection ? `/app/collections/${encodeURIComponent(collection.id)}` : "/app/workshop"}" data-route="${collection ? `/app/collections/${encodeURIComponent(collection.id)}` : "/app/workshop"}">Abrir ${icon("arrow")}</a></div></div><div class="dashboard-card"><span class="eyebrow">ÚLTIMO REPLAY</span>${replayCard}</div><div class="dashboard-card"><span class="eyebrow">PRÓXIMA AÇÃO</span><div class="activity-list"><span><i class="activity-icon">01</i><span>${recent ? "Retomar partida" : "Jogar seu primeiro combate"}<small>${recent ? recent.phase : "leva menos de 5 minutos"}</small></span></span><span><i class="activity-icon">+</i><span>Adicionar um pack<small>Workshop local</small></span></span></div></div></section>`;
    }
    if (screen === "onboarding") return `<section class="onboarding-screen"><p class="eyebrow">PRIMEIRA SESSÃO</p><h2>Entenda o sistema<br><em>jogando de verdade.</em></h2><p class="client-lede">Escolha uma coleção, monte seu campo e veja o motor resolver o combate. Você pode voltar aqui quando quiser.</p><div class="onboarding-steps"><a href="/app/collections" data-route="/app/collections"><b>01</b><span><strong>Escolha um pack</strong><small>Comece com ${escapeHtml(this.activeCollection().name)} ou importe o seu.</small></span>${icon("arrow")}</a><a href="/app/match" data-match-link><b>02</b><span><strong>Monte seu campo</strong><small>Compre unidades e descubra traços.</small></span>${icon("arrow")}</a><a href="/docs/replays" data-route="/docs/replays"><b>03</b><span><strong>Confira o resultado</strong><small>O replay mantém cada decisão verificável.</small></span>${icon("arrow")}</a></div></section>`;
    if (screen === "home") return `<section class="welcome-row"><div><p class="eyebrow">BEM-VINDO DE VOLTA</p><h2>Pronto para experimentar<br><em>uma nova composição?</em></h2><p>Você tem uma coleção ativa e três replays para revisar.</p><div class="hero-actions"><a class="button button-primary" href="/app/match" data-match-link>Continuar partida ${icon("arrow")}</a><a class="text-link" href="/app/collections" data-route="/app/collections">Ver coleção ${icon("arrow")}</a></div></div><div class="home-orbit"><span class="orbit-ring"></span><span class="orbit-core">✦</span><span class="orbit-label orbit-label-a">PACK<br><strong>01</strong></span><span class="orbit-label orbit-label-b">REPLAYS<br><strong>03</strong></span></div></section><section class="dashboard-grid"><div class="dashboard-card card-wide"><div class="card-heading"><div><span class="eyebrow">COLEÇÃO ATIVA</span><h3>${escapeHtml(this.activeCollection().name)}</h3></div><span class="tag tag-green">PRONTA</span></div><div class="collection-preview"><div class="collection-mark">${escapeHtml(this.activeCollection().id.slice(0, 2).toUpperCase())}</div><div><strong>${this.activeCollection().units} unidades · ${this.activeCollection().traits} traços</strong><small>v${escapeHtml(this.activeCollection().version)} · hash ${escapeHtml(shortHash(this.activeCollection().hash))}</small></div><a href="/app/collections" data-route="/app/collections">Abrir ${icon("arrow")}</a></div></div><div class="dashboard-card"><span class="eyebrow">ÚLTIMO REPLAY</span><h3>Leaf vs. Shadow</h3><p class="muted">Vitória · Round 06</p><div class="stat-line"><strong>04:32</strong><a href="/app/replays" data-route="/app/replays">Rever ${icon("arrow")}</a></div></div><div class="dashboard-card"><span class="eyebrow">ATIVIDADE</span><div class="activity-list"><span><i class="activity-icon">+</i><span>Pack importado<small>há 2 dias</small></span></span><span><i class="activity-icon">↗</i><span>Replay compartilhado<small>há 4 dias</small></span></span></div></div></section>`;
    if (screen === "play") return `<section class="play-hero"><div><p class="eyebrow">MODOS DISPONÍVEIS</p><h2>Escolha como<br><em>quer jogar hoje.</em></h2></div><p>O mesmo motor. Regras, dados e companhia definidos por você.</p></section><section class="mode-grid"><a class="mode-card mode-featured" href="/app/match" data-match-link><span class="mode-number">01</span><span class="mode-icon">${icon("play")}</span><h3>Partida rápida</h3><p>Entre com ${escapeHtml(this.activeCollection().name)} e teste sua próxima composição.</p><span class="mode-link">Começar ${icon("arrow")}</span></a><a class="mode-card" href="/app/lobby" data-route="/app/lobby"><span class="mode-number">02</span><span class="mode-icon">${icon("command")}</span><h3>Treino local</h3><p>Escolha um pack, jogadores locais, bots e uma seed determinística.</p><span class="mode-link">Configurar partida ${icon("arrow")}</span></a><a class="mode-card" href="/app/collections" data-route="/app/collections"><span class="mode-number">03</span><span class="mode-icon">${icon("collection")}</span><h3>Explorar coleções</h3><p>Descubra novos universos e adicione um pack ao seu client.</p><span class="mode-link">Explorar ${icon("arrow")}</span></a></section>`;
    if (screen === "collections") return `<section class="section-intro"><div><p class="eyebrow">BIBLIOTECA LOCAL</p><h2>O universo começa<br><em>com os seus dados.</em></h2></div><a class="button button-primary" href="/app/workshop" data-route="/app/workshop">Adicionar coleção ${icon("plus")}</a></section><section class="collection-grid">${this.store.collections().map((collection, index) => `<article class="collection-card${index === 0 ? " active" : ""}"><div class="collection-art art-leaf"><span>${escapeHtml(collection.name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase())}</span></div><div class="collection-card-body"><span class="tag tag-green">${index === 0 ? "ATIVA" : "PRONTA"}</span><h3>${escapeHtml(collection.name)}</h3><p>${collection.units} unidades · ${collection.traits} traços</p><div><small>v${escapeHtml(collection.version)} · ${escapeHtml(collection.hash)}</small><a href="/app/match" data-match-link>Jogar ${icon("play")}</a></div></div></article>`).join("")}<article class="collection-card collection-empty"><span>${icon("plus")}</span><h3>Crie sua coleção</h3><p>Importe um pack ou comece pelo schema.</p><a href="/app/workshop" data-route="/app/workshop">Abrir Workshop ${icon("arrow")}</a></article></section>`;
    if (screen === "workshop") return `<section class="section-intro"><div><p class="eyebrow">CRIAR E IMPORTAR</p><h2>Seu laboratório<br><em>de possibilidades.</em></h2></div><span class="tag tag-amber">API 1.0</span></section><section class="workshop-layout"><div class="dropzone"><span class="dropzone-icon">${icon("plus")}</span><h3>Solte um pack aqui</h3><p>ZIP com manifest e dados JSON · até 25 MB</p><button class="button button-primary" id="choose-pack" type="button">Escolher arquivo ${icon("arrow")}</button><input id="pack-file" type="file" accept=".zip,application/zip" hidden><span class="dropzone-or">ou cole uma URL pública abaixo</span><div class="url-input"><input id="pack-url" type="url" placeholder="https://…/minha-colecao.zip" aria-label="URL da coleção"><button id="load-pack-url" type="button" aria-label="Carregar URL">${icon("arrow")}</button></div><p class="workshop-status" role="status" aria-live="polite">${this.statusMessage}</p></div><div class="workshop-side"><div class="info-card"><span class="eyebrow">COMO FUNCIONA</span><div><b>01</b><span><strong>Validação segura</strong><small>Sem código executável vindo do pack.</small></span></div><div><b>02</b><span><strong>Hash reprodutível</strong><small>Todo mundo joga a mesma versão.</small></span></div><div><b>03</b><span><strong>Compartilhe fácil</strong><small>Arquivo ou URL, você decide.</small></span></div></div><a class="docs-card" href="/docs/mod-schema" data-route="/docs/mod-schema"><span>${icon("book")}</span><strong>Leia o formato de dados</strong><small>Entenda o contrato da API ${icon("arrow")}</small></a></div></section>`;
    if (screen === "replays") return `<section class="section-intro"><div><p class="eyebrow">HISTÓRICO DETERMINÍSTICO</p><h2>Reveja decisões.<br><em>Não só resultados.</em></h2></div><button class="button button-quiet" type="button">Importar replay ${icon("arrow")}</button></section><section class="replay-table"><div class="table-head"><span>PARTIDA</span><span>COLEÇÃO</span><span>RESULTADO</span><span>DURAÇÃO</span><span></span></div>${["Leaf vs. Shadow", "First experiment", "Three-trait test"].map((name, index) => `<a class="table-row" href="/app/match" data-match-link><span><i class="replay-thumb">${index === 0 ? "✦" : "◈"}</i><strong>${name}</strong></span><span>${escapeHtml(this.activeCollection().name)}</span><span class="result-${index === 1 ? "loss" : "win"}">${index === 1 ? "DERROTA" : "VITÓRIA"}</span><span>0${4 + index}:3${index}</span><span>${icon("arrow")}</span></a>`).join("")}</section>`;
    if (screen === "profile") return `<section class="profile-hero"><span class="profile-large">L</span><div><p class="eyebrow">PERFIL LOCAL</p><h2>Lucas</h2><p>Experimentador · entrou em 2026</p></div><button class="button button-quiet" type="button">Editar perfil</button></section><section class="profile-stats"><div><strong>12</strong><span>unidades criadas</span></div><div><strong>03</strong><span>replays salvos</span></div><div><strong>08</strong><span>horas exploradas</span></div></section>`;
    return `<section class="settings-list"><div class="section-intro"><div><p class="eyebrow">PREFERÊNCIAS</p><h2>Configurações</h2></div></div><div class="setting-row"><span><strong>Reduzir movimento</strong><small>Respeitar a preferência do sistema em animações.</small></span><input id="pref-motion" type="checkbox" aria-label="Reduzir movimento"${this.store.preference("reducedMotion") ? " checked" : ""}></div><div class="setting-row"><span><strong>Modo de alto contraste</strong><small>Aumentar contraste de bordas e textos de suporte.</small></span><input id="pref-contrast" type="checkbox" aria-label="Modo de alto contraste"${this.store.preference("highContrast") ? " checked" : ""}></div><div class="setting-row"><span><strong>Dados locais</strong><small>Seus packs e replays ficam no navegador.</small></span><button class="text-link" type="button">Gerenciar ${icon("arrow")}</button></div></section>`;
  }

  private bindLinks(): void {
    this.root.querySelectorAll<HTMLElement>("[data-route]").forEach((element) => element.addEventListener("click", (event) => {
      const href = element.dataset.route;
      if (!href || element.hasAttribute("data-match-link")) return;
      event.preventDefault();
      this.router.go(parseRoute(href));
    }));
    const more = this.root.querySelector<HTMLButtonElement>("[data-mobile-more]");
    const panel = this.root.querySelector<HTMLElement>("#mobile-secondary-nav");
    if (more && panel && !more.dataset.bound) {
      more.dataset.bound = "true";
      more.addEventListener("click", () => { const open = more.getAttribute("aria-expanded") === "true"; more.setAttribute("aria-expanded", String(!open)); panel.hidden = open; if (!open) panel.querySelector<HTMLElement>("a")?.focus(); });
      this.root.addEventListener("keydown", (event) => { if (event.key === "Escape" && more.getAttribute("aria-expanded") === "true") { more.setAttribute("aria-expanded", "false"); panel.hidden = true; more.focus(); } });
    }
  }

  private bindClientActions(): void {
    const routeName = this.activeRoute.name;
    if (routeName === "public" || routeName === "docs" || routeName === "match" || routeName === "collection" || routeName === "replay") return;
    if (routeName === "lobby") return;
    if (routeName === "replays") {
      const input = this.root.querySelector<HTMLInputElement>("#replay-file");
      this.root.querySelector<HTMLButtonElement>("#choose-replay")?.addEventListener("click", () => input?.click());
      input?.addEventListener("change", () => { const file = input.files?.[0]; if (file) void this.importReplayFile(file); input.value = ""; });
      return;
    }
    if (routeName === "settings") {
      this.root.querySelector<HTMLInputElement>("#pref-motion")?.addEventListener("change", (event) => { this.store.setPreference("reducedMotion", (event.target as HTMLInputElement).checked); this.render(); });
      this.root.querySelector<HTMLInputElement>("#pref-contrast")?.addEventListener("change", (event) => { this.store.setPreference("highContrast", (event.target as HTMLInputElement).checked); this.render(); });
      return;
    }
    if (routeName !== "workshop") return;
    const fileInput = this.root.querySelector<HTMLInputElement>("#pack-file");
    const choose = this.root.querySelector<HTMLButtonElement>("#choose-pack");
    const urlInput = this.root.querySelector<HTMLInputElement>("#pack-url");
    const urlButton = this.root.querySelector<HTMLButtonElement>("#load-pack-url");
    choose?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (file) void this.importFile(file);
      fileInput.value = "";
    });
    urlButton?.addEventListener("click", () => { if (urlInput?.value.trim()) void this.importUrl(urlInput.value.trim()); });
    urlInput?.addEventListener("keydown", (event) => { if (event.key === "Enter" && urlInput.value.trim()) void this.importUrl(urlInput.value.trim()); });
  }

  private async importFile(file: File): Promise<void> {
    this.lastImport = () => this.importFile(file);
    this.importStatus = { phase: "loading", message: "Validando pack…" };
    this.render();
    try {
      const bundle = await loadBundleFromFile(file);
      await this.saveBundle(bundle, "file");
      this.lastImport = null;
      this.importStatus = { phase: "success", message: `Coleção “${bundle.manifest.name}” adicionada ao client.` };
    } catch (error) {
      this.importStatus = { phase: importPhaseForError(error), message: error instanceof Error ? error.message : String(error) };
    }
    this.render();
  }

  private async importReplayFile(file: File): Promise<void> {
    this.statusMessage = "Validando replay…";
    this.render();
    try {
      const replay = importReplay(await file.text());
      const collection = this.store.collections().find((entry) => entry.hash.toLowerCase() === replay.mod_hash.toLowerCase());
      if (!collection) throw new Error("Instale a coleção correspondente ao hash do replay antes de guardá-lo.");
      this.store.addReplay({ id: `import-${Date.now()}`, name: `Replay importado · ${replay.mod_hash.slice(0, 8)}`, collectionId: collection.id, collectionName: collection.name, result: "unfinished", round: 0, duration: "arquivo", createdAt: replay.created_at ?? new Date().toISOString(), hash: replay.final_state_hash ?? replay.mod_hash, packHash: replay.mod_hash, payload: JSON.stringify(replay), replayValidated: false });
      this.statusMessage = "Replay importado. Abra-o para reexecutar e validar.";
    } catch (error) {
      this.statusMessage = error instanceof Error ? error.message : String(error);
    }
    this.render();
  }

  private async importUrl(url: string): Promise<void> {
    this.lastImport = () => this.importUrl(url);
    this.importStatus = { phase: "loading", message: "Baixando e validando pack…" };
    this.render();
    try {
      const { bundle } = await loadBundleFromUrl(url);
      await this.saveBundle(bundle, "url");
      this.lastImport = null;
      this.importStatus = { phase: "success", message: `Coleção “${bundle.manifest.name}” adicionada ao client.` };
    } catch (error) {
      this.importStatus = { phase: importPhaseForError(error), message: error instanceof Error ? error.message : String(error) };
    }
    this.render();
  }

  private async saveBundle(bundle: PluginBundle, source: PersistedCollectionRecord["source"]): Promise<void> {
    const record = await installValidatedCollection(bundle, source, this.store);
    this.activeBundle = bundle;
    this.appState = this.store.appState();
    applySettingsToRoot(this.appState.settings, this.root.ownerDocument.documentElement);
    this.importStatus = { phase: "success", message: `Coleção “${record.name}” adicionada ao client.` };
  }
}
