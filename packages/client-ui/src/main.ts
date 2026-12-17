import "./styles/product.css";
import "./styles/motion.css";
import "./styles/icons.css";
import "./styles/game.css";
import "./styles/public-site.css";
import "./styles/product-overrides.css";
import "./styles/csp-runtime.css";
import "./styles/match-screen.css";
import "./styles/abu-theme.css";
import type { PluginBundle } from "./types.ts";
import { append, makeElement } from "./ui/dom.ts";
import { AppRouter, type Route } from "./app/router.ts";
import { DEFAULT_COLLECTION_METADATA, loadCanonicalState, saveCanonicalState } from "./app/persistence.ts";
import type { ClientStore } from "./app/store.ts";
import { renderPublicSite } from "./screens/public-site.ts";
import { renderDocs } from "./screens/docs.ts";
import { installPerformanceBudgetMonitor } from "./performanceBudget.ts";
import type { LocalServerInput } from "./screens/lobby.ts";
import type { LocalMultiplayerClient } from "./multiplayer/local-client.ts";
import type { RemoteMatchTransport } from "./multiplayer/remote-transport.ts";

// Static imports above never touch the rules engine: public pages boot
// without downloading or initializing the engine module graph.
type EngineHandle = { dispose(): void };
type ClientShell = {
  showMatchFrame(): HTMLElement;
  showMatchLoading(message?: string): HTMLElement;
  showMatchError(message: string, actions: { retry: () => void; fallback: () => void }): HTMLElement;
  onMatchRequested(callback: (bundle?: PluginBundle) => void): void;
  onServerMatchRequested(callback: (input: LocalServerInput, client: LocalMultiplayerClient) => void): void;
  onPublicMatchRequested(callback: (matchId: string, client: RemoteMatchTransport, spectator: boolean) => void): void;
  reconnectPublicMatch(matchId: string, spectator: boolean): Promise<RemoteMatchTransport>;
  completePublicMatch(matchId: string, playerId: number): Promise<void>;
  releaseLocalServerMatch(roomId?: string): void;
  releasePublicMatch(matchId?: string): void;
};

const bootEl = document.getElementById("boot");
const appRoot = document.getElementById("app");
if (!appRoot) throw new Error("#app missing");
const router = new AppRouter();
// Browser-local monitor only: budgets are observable in QA without telemetry.
const performanceMonitor = installPerformanceBudgetMonitor(document);
// Boot routing: "/" renders the public site, "/docs/*" renders docs,
// every other path lazily mounts the client shell. The engine module
// graph loads only when entering an actual match route.
let shellPromise: Promise<ClientShell> | null = null;
let activeMatchApp: EngineHandle | null = null;
let bootGeneration = 0;
let pendingLocalServerMatch: { input: LocalServerInput; client: LocalMultiplayerClient } | null = null;
let pendingPublicMatch: { matchId: string; client: RemoteMatchTransport; spectator: boolean } | null = null;

function isEngineRoute(route: Route): boolean {
  return route.name === "match";
}

function registerOfflineShell(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((error) => {
    console.warn("[offline] service worker registration failed", error);
  });
}

const FALLBACK_BUNDLE: PluginBundle = {
  manifest: { id: "procedural_fallback", name: "Procedural Training Ground", version: "0.1.0", api_version: "1.0.0", description: "Offline-safe procedural fallback for first-run recovery." },
  units: [
    { id: "fallback_guard", name: "Fallback Guard", cost: 1, traits: [], ability_id: "fallback_strike", stats: { hp: 500, atk: 35, armor: 10, mr: 10, range: 1, attack_speed_milli: 700 } },
    { id: "fallback_scout", name: "Fallback Scout", cost: 1, traits: [], ability_id: "fallback_strike", stats: { hp: 420, atk: 40, armor: 8, mr: 8, range: 2, attack_speed_milli: 720 } },
  ],
  traits: [],
  abilities: [{ id: "fallback_strike", name: "Training Strike", mana_cost: 60, trigger: "ON_CAST", targeting: { type: "NEAREST_ENEMY", count: 1 }, effects: [{ type: "DAMAGE", amount: 80, scaling: "NONE" }] }],
};

function setBoot(msg: string): void {
  const sub = bootEl?.querySelector(".boot-sub");
  if (sub) sub.textContent = msg;
}

function completeBoot(): void {
  // Keep the fixed overlay mounted so hiding it does not register as a CLS shift.
  bootEl?.classList.add("is-complete");
  bootEl?.setAttribute("aria-hidden", "true");
}

async function ensureShell(): Promise<ClientShell> {
  if (!shellPromise) {
    shellPromise = (async () => {
      const { AppShell } = await import("./app/shell.ts");
      const shell = new AppShell(appRoot!, router) as unknown as ClientShell;
      shell.onMatchRequested((bundle) => { void boot(bundle); });
      shell.onServerMatchRequested((input, client) => {
        pendingLocalServerMatch = { input, client };
        pendingPublicMatch = null;
        router.go({ name: "match", id: input.roomId });
      });
      shell.onPublicMatchRequested((matchId, client, spectator) => {
        pendingPublicMatch = { matchId, client, spectator };
        pendingLocalServerMatch = null;
        router.go({ name: "match", id: matchId });
      });
      return shell;
    })();
  }
  return shellPromise;
}

/**
 * Surgically removes one invalid saved-replay record from canonical storage.
 * Never touches collections, preferences, profile, recent matches, or the
 * in-progress checkpoint — even when the checkpoint belongs to another
 * match. Best-effort: storage failures only warn so boot can still surface
 * the actionable recovery message.
 */
function removeInvalidSavedReplay(store: ClientStore, replayId: string): void {
  try {
    const persisted = loadCanonicalState(store.storage);
    if (!persisted.replays.some((entry) => entry.id === replayId)) return;
    saveCanonicalState({ ...persisted, replays: persisted.replays.filter((entry) => entry.id !== replayId) }, store.storage);
  } catch (error) {
    console.warn("[replay] failed to remove invalid saved replay", error);
  }
}

async function startMatch(bundle: PluginBundle, generation = bootGeneration): Promise<void> {
  const productShell = await ensureShell();
  const engine = await import("./bridge.ts");
  const matchFlow = await import("./bundle.ts");
  const { ClientStore } = await import("./app/store.ts");
  const replayFlow = await import("./replay.ts");
  const { App } = await import("./ui/app.ts");
  productShell.showMatchLoading("Validando coleção e preparando o motor...");
  const prepared = await matchFlow.prepareBundleForMatch(bundle);
  let assetFiles: Map<string, Uint8Array> | undefined;
  const preparedHash = prepared.modHash?.toLowerCase();
  if (preparedHash) {
    try {
      const contentRecord = await (await import("./modCache.ts")).getCachedContentRecord(preparedHash);
      if (contentRecord?.semanticHash === preparedHash) assetFiles = contentRecord.files;
    } catch (error) {
      console.warn("[pack-assets] local art cache unavailable; using procedural unit art", error);
    }
  }
  setBoot(`Iniciando ${prepared.manifest.name}…`);
  const { modHash: _m, ...plugin } = prepared;
  const currentRoute = router.current();
  const matchId = currentRoute.name === "match" ? currentRoute.id : undefined;
  const localLaunch = matchId
    ? (await import("./screens/lobby.ts")).localMatchSettingsFromId(matchId)
    : null;
  const store = new ClientStore();
  const savedReplay = matchId ? store.replays().find((replay) => replay.id === matchId && replay.payload) : undefined;
  const checkpoint = store.inProgressMatch();
  const resumableCheckpoint = checkpoint && (!matchId || checkpoint.id === matchId) ? checkpoint : undefined;
  const activeMatchId = resumableCheckpoint?.id ?? savedReplay?.id ?? matchId;
  let match: ConstructorParameters<typeof App>[1];
  if (resumableCheckpoint?.replayPayload) {
    try {
      const currentEngineVersion = await engine.engineVersion();
      const replay = replayFlow.importReplay(resumableCheckpoint.replayPayload, { modHash: prepared.modHash, legacyModId: prepared.manifest.id, engineVersion: currentEngineVersion });
      const result = await replayFlow.reexecuteReplay(replay, prepared, undefined, currentEngineVersion);
      match = result.match as ConstructorParameters<typeof App>[1];
    } catch (error) {
      store.clearInProgressMatch();
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`A partida salva foi invalidada por incompatibilidade de coleção ou motor (${reason}). O checkpoint foi removido; tente novamente para começar uma nova partida.`);
    }
  } else if (savedReplay?.payload) {
    // Saved-replay recovery: a stale/corrupt payload (collection or engine
    // changed since it was recorded) must fail deterministically without
    // breaking boot and without touching unrelated state. Only the invalid
    // replay record is removed — collections and in-progress checkpoints
    // (including another match's checkpoint) are preserved. The thrown
    // message is actionable: boot() renders it with retry/fallback actions
    // so the user can return to the initial state or start a new match.
    try {
      const currentEngineVersion = await engine.engineVersion();
      const replay = replayFlow.importReplay(savedReplay.payload, { modHash: prepared.modHash, legacyModId: prepared.manifest.id, engineVersion: currentEngineVersion });
      const result = await replayFlow.reexecuteReplay(replay, prepared, undefined, currentEngineVersion);
      store.addReplay({ ...savedReplay, replayValidated: true });
      match = result.match as ConstructorParameters<typeof App>[1];
    } catch (error) {
      removeInvalidSavedReplay(store, savedReplay.id);
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`O replay salvo foi invalidado por incompatibilidade de coleção ou motor (${reason}). O replay inválido foi removido; as coleções e os checkpoints de outras partidas foram preservados. Tente novamente para voltar ao início ou começar uma nova partida.`);
    }
  } else {
    const seed = localLaunch?.seed ?? engine.QA_SEED;
    match = localLaunch?.format === "eight_player"
      ? await engine.createEightPlayerMatch(plugin, seed, prepared.modHash)
      : await engine.createMatch(plugin, seed, prepared.modHash);
  }
  if (generation !== bootGeneration || !isEngineRoute(router.current())) return;
  completeBoot();
  appRoot!.hidden = false;
  activeMatchApp?.dispose();
  activeMatchApp = new App(productShell.showMatchFrame(), match, prepared, () => router.go({ name: "home" }), activeMatchId, performanceMonitor, (matchId) => router.go({ name: "result", id: matchId }), assetFiles);
}

function startFallback(): void {
  void ensureShell().then((productShell) => {
    productShell.showMatchLoading("Abrindo o campo de treino local...");
    void startMatch(FALLBACK_BUNDLE, bootGeneration).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      void ensureShell().then((ready) => {
        ready.showMatchError(message, { retry: () => { void boot(); }, fallback: startFallback });
      });
      console.error(error);
    });
  });
}

async function boot(bundleOverride?: PluginBundle): Promise<void> {
  if (!isEngineRoute(router.current())) return;
  const generation = ++bootGeneration;
  const productShell = await ensureShell();
  // Always auto-load the bundled pack — no form hell.
  // Advanced zip/URL lives in the in-game "Mod avançado" panel.
  setBoot("Baixando coleção padrão…");
  productShell.showMatchLoading("Baixando coleção padrão...");
  try {
    const loader = await import("./modLoad.ts");
    const { ClientStore } = await import("./app/store.ts");
    const persisted = new ClientStore();
    const selectedHash = persisted.selectedCollectionHash();
    const checkpointHash = persisted.inProgressMatch()?.collectionHash;
    const { setCacheProtection } = await import("./modCache.ts");
    setCacheProtection({ selectedHash, checkpointHashes: checkpointHash ? [checkpointHash] : [] });
    // A reload must reopen the selected validated collection from its cache;
    // silently falling back to the reference pack would invalidate checkpoints
    // and make the persisted selection appear lost.
    const bundle = bundleOverride ?? (selectedHash
      ? await loader.loadBundleFromCache(selectedHash)
      : await loader.loadDefaultReference());
    if (generation !== bootGeneration || !isEngineRoute(router.current())) return;
    setBoot("Compilando partida (wasm)…");
    await startMatch(bundle, generation);
    if (generation !== bootGeneration || !isEngineRoute(router.current())) return;
  } catch (error) {
    if (generation !== bootGeneration || !isEngineRoute(router.current())) return;
    const message = error instanceof Error ? error.message : String(error);
    productShell.showMatchError(message, {
      retry: () => { void boot(); },
      fallback: startFallback,
    });
    console.error(error);
  }
}

async function bootServerMatch(request: { input: LocalServerInput; client: LocalMultiplayerClient }, generation = bootGeneration): Promise<void> {
  const productShell = await ensureShell();
  const requestMatches = (): boolean => pendingLocalServerMatch?.input.roomId === request.input.roomId && pendingLocalServerMatch?.client === request.client;
  productShell.showMatchLoading("Abrindo o estado autoritativo da sala...");
  try {
    const loader = await import("./modLoad.ts");
    const matchFlow = await import("./bundle.ts");
    const bundle = request.input.collectionHash === DEFAULT_COLLECTION_METADATA.hash
      ? await loader.loadDefaultReference()
      : await loader.loadBundleFromCache(request.input.collectionHash);
    const prepared = await matchFlow.prepareBundleForMatch(bundle);
    if (prepared.modHash !== request.input.collectionHash) throw new Error("O hash da coleção local não coincide com o hash da sala.");
    if (generation !== bootGeneration || !isEngineRoute(router.current()) || !requestMatches()) return;
    const { RemoteApp } = await import("./ui/remote-app.ts");
    completeBoot();
    appRoot!.hidden = false;
    activeMatchApp?.dispose();
    activeMatchApp = new RemoteApp(productShell.showMatchFrame(), request.client, request.input.roomId, prepared, () => {
      pendingLocalServerMatch = null;
      productShell.releaseLocalServerMatch(request.input.roomId);
      router.go({ name: "home" });
    }, request.input.assetFiles);
  } catch (error) {
    if (generation !== bootGeneration || !isEngineRoute(router.current()) || !requestMatches()) return;
    const message = error instanceof Error ? error.message : String(error);
    productShell.showMatchError(message, {
      retry: () => { void bootServerMatch(request, generation); },
      fallback: () => {
        pendingLocalServerMatch = null;
        productShell.releaseLocalServerMatch(request.input.roomId);
        void boot();
      },
    });
  }
}

async function bootPublicMatch(request: { matchId: string; client: RemoteMatchTransport; spectator: boolean }, generation = bootGeneration): Promise<void> {
  const productShell = await ensureShell();
  const requestMatches = (): boolean => pendingPublicMatch?.matchId === request.matchId && pendingPublicMatch.client === request.client;
  productShell.showMatchLoading(request.spectator ? "Abrindo a visão pública da arena..." : "Abrindo sua arena autoritativa...");
  try {
    const loader = await import("./modLoad.ts");
    const matchFlow = await import("./bundle.ts");
    const bundle = await loader.loadDefaultReference();
    const prepared = await matchFlow.prepareBundleForMatch(bundle);
    if (prepared.modHash?.toLowerCase() !== DEFAULT_COLLECTION_METADATA.hash.toLowerCase()) {
      throw new Error("A coleção de referência não coincide com as regras da arena pública.");
    }
    if (generation !== bootGeneration || !isEngineRoute(router.current()) || !requestMatches()) return;
    const { RemoteApp } = await import("./ui/remote-app.ts");
    completeBoot();
    appRoot!.hidden = false;
    activeMatchApp?.dispose();
    activeMatchApp = new RemoteApp(productShell.showMatchFrame(), request.client, request.matchId, prepared, () => {
      pendingPublicMatch = null;
      productShell.releasePublicMatch(request.matchId);
      router.go({ name: "home" });
    }, undefined, request.spectator, request.spectator ? undefined : async () => {
      const playerId = request.client.playerId();
      if (playerId === null) throw new Error("O servidor não confirmou o assento do jogador para validar o resultado.");
      await productShell.completePublicMatch(request.matchId, playerId);
      if (!requestMatches() || !isEngineRoute(router.current())) return;
      pendingPublicMatch = null;
      productShell.releasePublicMatch(request.matchId);
      router.go({ name: "result", id: request.matchId });
    }, async () => productShell.reconnectPublicMatch(request.matchId, request.spectator));
  } catch (error) {
    if (generation !== bootGeneration || !isEngineRoute(router.current()) || !requestMatches()) return;
    const message = error instanceof Error ? error.message : String(error);
    productShell.showMatchError(message, {
      retry: () => { void bootPublicMatch(request, generation); },
      fallback: () => {
        pendingPublicMatch = null;
        productShell.releasePublicMatch(request.matchId);
        void boot();
      },
    });
  }
}

function showBootError(root: HTMLElement, message: string, actions: { retry: () => void; fallback: () => void }): void {
  const documentRef = root.ownerDocument;
  const card = makeElement(documentRef, "div", "boot-card");
  const error = makeElement(documentRef, "div", "boot-sub boot-error-message", message);
  const hint = makeElement(
    documentRef,
    "p",
    undefined,
    "Recarregue a página. Se persistir, o deploy pode estar sem reference-mod.json.",
  );
  hint.classList.add("boot-error-hint");
  const controls = makeElement(documentRef, "div", "onboarding-actions");
  const retry = makeElement(documentRef, "button", "btn-tft tactical-button", "Tentar novamente") as HTMLButtonElement;
  retry.type = "button";
  retry.setAttribute("data-focus-key", "boot:retry");
  retry.addEventListener("click", actions.retry);
  const fallback = makeElement(documentRef, "button", "onboarding-dismiss", "Usar fallback offline") as HTMLButtonElement;
  fallback.type = "button";
  fallback.setAttribute("data-focus-key", "boot:fallback");
  fallback.addEventListener("click", actions.fallback);
  append(controls, retry, fallback);
  append(card, makeElement(documentRef, "div", "boot-logo", "ERRO"), error, hint, controls);
  root.replaceChildren(card);
}

function renderRoute(route: Route): void {
  if (!isEngineRoute(route)) {
    bootGeneration += 1;
    activeMatchApp?.dispose();
    activeMatchApp = null;
    const stalePublicMatch = pendingPublicMatch;
    pendingPublicMatch = null;
    if (stalePublicMatch) void ensureShell().then((shell) => shell.releasePublicMatch(stalePublicMatch.matchId));
  }
  void ensureShell().then(() => {
    completeBoot();
    appRoot!.hidden = false;
    if (isEngineRoute(router.current())) {
      const route = router.current();
      const pending = pendingLocalServerMatch;
      const publicPending = pendingPublicMatch;
      if (publicPending && route.name === "match" && route.id === publicPending.matchId) void bootPublicMatch(publicPending);
      else if (pending && route.name === "match" && route.id === pending.input.roomId) void bootServerMatch(pending);
      else void boot();
    }
  });
}

registerOfflineShell();
router.subscribe((route) => {
  renderRoute(route);
});
renderRoute(router.current());
