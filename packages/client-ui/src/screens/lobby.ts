import type { CollectionRecord } from "../app/store.ts";
import type { LocalClientHandlers, LocalCreatedRoom } from "../multiplayer/local-client.ts";
import type { PublicQueueStatus } from "../multiplayer/public-client.ts";
import type { RemoteMatchTransport } from "../multiplayer/remote-transport.ts";

const LOBBY_STORAGE_KEY = "tft-modular.lobby-draft.v1";

export type LobbyDraft = {
  mode: "local";
  format: "duel" | "eight_player";
  collectionHash: string | null;
  localPlayers: number;
  bots: number;
  seed: string;
};

export type LobbyStart = LobbyDraft & { matchId: string };

export type LobbyActions = {
  onStart: (draft: LobbyStart) => void;
  onOpenWorkshop: () => void;
  onCreateServerRoom?: (input: LocalServerInput) => Promise<LocalCreatedRoom>;
  onConnectServerRoom?: (input: LocalServerInput, handlers: LocalClientHandlers) => Promise<string | void>;
  onLeaveServerRoom?: () => void;
  onResyncServerRoom?: (roomId: string, afterServerSeq: number) => void;
  onOpenServerMatch?: (input: LocalServerInput) => void;
  serverCollectionHash?: string;
  serverCollectionName?: string;
  publicConfigured?: boolean;
  publicStatusMessage?: string;
  publicAuthenticated?: boolean;
  publicAuthReady?: Promise<{ authenticated: boolean; error: string | null }>;
  onPublicLogin?: () => Promise<never>;
  onPublicLogout?: () => void;
  onPublicQueueStatus?: () => Promise<PublicQueueStatus>;
  onPublicJoinQueue?: () => Promise<PublicQueueStatus>;
  onPublicLeaveQueue?: () => Promise<void>;
  onPublicConnectMatch?: (matchId: string, spectator: boolean, handlers: LocalClientHandlers) => Promise<RemoteMatchTransport>;
  onOpenPublicMatch?: (matchId: string, client: RemoteMatchTransport, spectator: boolean) => void;
};

export type LocalServerInput = {
  baseUrl: string;
  identity: string;
  opponentId: string;
  roomId: string;
  collectionHash: string;
  /** Validated pack bytes attached only after the authoritative room handshake. */
  assetFiles?: Map<string, Uint8Array>;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

function storage(): Storage | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

function defaultDraft(collections: CollectionRecord[], selectedHash: string | null): LobbyDraft {
  const collectionHash = collections.some((entry) => entry.hash === selectedHash)
    ? selectedHash
    : collections[0]?.hash ?? null;
  return { mode: "local", format: "duel", collectionHash, localPlayers: 1, bots: 1, seed: "42" };
}

function readDraft(collections: CollectionRecord[], selectedHash: string | null): LobbyDraft {
  const fallback = defaultDraft(collections, selectedHash);
  try {
    const raw = storage()?.getItem(LOBBY_STORAGE_KEY);
    if (!raw) return fallback;
    const value = JSON.parse(raw) as Partial<LobbyDraft>;
    const collectionHash = typeof value.collectionHash === "string" && collections.some((entry) => entry.hash === value.collectionHash)
      ? value.collectionHash
      : fallback.collectionHash;
    const localPlayers = value.localPlayers === 1 || value.localPlayers === 2 ? value.localPlayers : fallback.localPlayers;
    const bots = typeof value.bots === "number" && Number.isInteger(value.bots) && value.bots >= 0 && value.bots <= 7 ? value.bots : fallback.bots;
    const format = value.format === "eight_player" ? "eight_player" : "duel";
    const seed = typeof value.seed === "string" && /^[0-9]+$/.test(value.seed) && value.seed.length <= 20 ? value.seed : fallback.seed;
    return { mode: "local", format, collectionHash, localPlayers, bots, seed };
  } catch {
    return fallback;
  }
}

function writeDraft(draft: LobbyDraft): void {
  try { storage()?.setItem(LOBBY_STORAGE_KEY, JSON.stringify(draft)); } catch { /* local draft is best effort */ }
}

export function createLocalMatchId(seed: string, now = Date.now(), format: LobbyDraft["format"] = "duel"): string {
  const normalizedSeed = seed.replace(/[^0-9A-Za-z_-]/g, "-").slice(0, 20) || "42";
  return `local-${format === "eight_player" ? "8p-" : ""}${normalizedSeed}-${now.toString(36)}`;
}

export function localMatchSettingsFromId(matchId: string): { format: LobbyDraft["format"]; seed: bigint } | null {
  const match = /^local-(8p-)?([0-9]+)-[0-9a-z]+$/i.exec(matchId);
  if (!match?.[2] || match[2].length > 20) return null;
  try {
    const seed = BigInt(match[2]);
    if (seed > 18_446_744_073_709_551_615n) return null;
    return { format: match[1] ? "eight_player" : "duel", seed };
  } catch {
    return null;
  }
}

export function renderLobby(
  root: HTMLElement,
  collections: CollectionRecord[],
  selectedHash: string | null,
  actions: LobbyActions,
): (() => void) | void {
  const draft = readDraft(collections, selectedHash);
  const searchParams = typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search) : null;
  const initialServerUrl = searchParams?.get("server") || "http://127.0.0.1:8788";
  const initialIdentity = searchParams?.get("identity") || searchParams?.get("player") || "alice";
  const initialOpponent = searchParams?.get("opponent") || "bob";
  const initialRoom = searchParams?.get("room") || "";
  const hasServerTransport = Boolean(actions.onCreateServerRoom && actions.onConnectServerRoom);
  const hasPublicTransport = Boolean(actions.onPublicConnectMatch && actions.onOpenPublicMatch);
  const hasNetworkModes = hasServerTransport || hasPublicTransport;
  const modePicker = hasNetworkModes ? `<div class="lobby-mode-picker" role="group" aria-label="Modo de partida"><button class="lobby-mode-button is-active" type="button" data-lobby-mode="local" aria-pressed="true"><strong>Treino offline</strong><small>Motor local, sem rede</small></button>${hasServerTransport ? `<button class="lobby-mode-button" type="button" data-lobby-mode="server" aria-pressed="false"><strong>Sala privada</strong><small>Servidor local para testes</small></button>` : ""}${hasPublicTransport ? `<button class="lobby-mode-button" type="button" data-lobby-mode="public" aria-pressed="false"><strong>Arena pública</strong><small>Oito jogadores · online</small></button>` : ""}</div>` : "";
  const serverPackHelp = "O pack selecionado é enviado ao criar a sala e verificado por hash antes do primeiro comando.";
  const createServerButtonDisabled = collections.length ? "" : " disabled";
  const connectServerButtonDisabled = "";
  const serverCard = hasServerTransport ? `<form class="lobby-card lobby-server-card" id="local-server-form" hidden><div class="lobby-card-heading"><div><span class="eyebrow">MULTIPLAYER / LOOPBACK</span><h3>Conecte duas abas<br><em>no mesmo servidor.</em></h3></div><span class="tag tag-amber">OPT-IN</span></div><p class="lobby-help">Use o executável local em <code>127.0.0.1:8788</code>. A identidade abaixo é apenas de teste e não é autenticação. ${serverPackHelp}</p><label for="lobby-server-url">Endereço do servidor<input id="lobby-server-url" type="url" value="${escapeHtml(initialServerUrl)}" autocomplete="url" spellcheck="false"></label><div class="lobby-fields"><label for="lobby-server-identity">Sua identidade de teste<input id="lobby-server-identity" type="text" value="${escapeHtml(initialIdentity)}" maxlength="96" autocomplete="off" spellcheck="false"></label><label for="lobby-server-opponent">Identidade do oponente<input id="lobby-server-opponent" type="text" value="${escapeHtml(initialOpponent)}" maxlength="96" autocomplete="off" spellcheck="false"></label></div><label for="lobby-server-room">Código da sala<input id="lobby-server-room" type="text" value="${escapeHtml(initialRoom)}" placeholder="Criar uma sala ou cole um código" maxlength="96" autocomplete="off" spellcheck="false"></label><div class="lobby-actions"><button class="button button-primary" id="create-server-room" type="button"${createServerButtonDisabled}>Criar sala e conectar</button><button class="button button-quiet" id="connect-server-room" type="button"${connectServerButtonDisabled}>Conectar à sala</button><button class="text-link" id="leave-server-room" type="button" disabled>Sair da sala</button><button class="button button-secondary" id="open-server-match" type="button" hidden>Abrir partida autoritativa</button></div><p class="lobby-status" id="server-lobby-status" role="status" aria-live="polite" aria-atomic="true"></p><div class="lobby-server-meta" data-server-meta hidden><span data-server-connection>Desconectado</span><span data-server-seq>seq 0</span><button class="text-link" id="resync-server-room" type="button" disabled>Re-sincronizar</button></div></form>` : "";
  const publicCard = hasPublicTransport ? `<section class="lobby-card lobby-public-card" id="public-match-form" hidden><div class="lobby-card-heading"><div><span class="eyebrow">MULTIPLAYER / ABU UNIVERSE</span><h3>Entre no portal<br><em>da arena pública.</em></h3></div><span class="tag ${actions.publicConfigured ? "tag-green" : "tag-amber"}" data-public-state>${actions.publicConfigured ? "ONLINE" : "STAGING"}</span></div><p class="lobby-help" id="public-config-note">${escapeHtml(actions.publicStatusMessage || "As partidas públicas reúnem oito jogadores e permitem até dois espectadores.")}</p><div class="lobby-actions lobby-public-auth"><button class="button button-primary" id="public-login" type="button"${actions.publicConfigured && !actions.publicAuthenticated ? "" : " disabled"}${actions.publicAuthenticated ? " hidden" : ""}>Entrar com conta</button><button class="button button-quiet" id="public-logout" type="button"${actions.publicAuthenticated ? "" : " hidden"}>Sair da conta</button><span class="public-auth-state" id="public-auth-state" aria-live="polite">${actions.publicAuthenticated ? "Conta conectada" : "Entre para jogar online"}</span></div><div class="public-queue-panel"><div><span class="eyebrow">MATCHMAKING</span><strong>Fila global · 8 assentos</strong><small>O pareamento começa quando oito contas estiverem prontas.</small></div><div class="lobby-actions"><button class="button button-primary" id="public-join-queue" type="button"${actions.publicConfigured && actions.publicAuthenticated ? "" : " disabled"}>Entrar na fila</button><button class="button button-quiet" id="public-leave-queue" type="button" hidden>Sair da fila</button><button class="button button-secondary" id="public-open-match" type="button" hidden>Abrir minha partida</button></div></div><p class="lobby-status" id="public-lobby-status" role="status" aria-live="polite" aria-atomic="true"></p><details class="public-spectator"><summary>Assistir a uma partida</summary><label for="public-match-id">Código da partida<input id="public-match-id" type="text" maxlength="96" placeholder="Cole o ID público da partida" autocomplete="off" spellcheck="false"></label><button class="button button-quiet" id="public-watch-match" type="button"${actions.publicConfigured && actions.publicAuthenticated ? "" : " disabled"}>Assistir com atraso de uma rodada</button></details></section>` : "";
  const collectionOptions = collections.length
    ? collections.map((entry) => `<option value="${escapeHtml(entry.hash)}"${entry.hash === draft.collectionHash ? " selected" : ""}>${escapeHtml(entry.name)} · v${escapeHtml(entry.version)}</option>`).join("")
    : "<option value=\"\">Nenhuma coleção instalada</option>";
  const selectedCollection = collections.find((entry) => entry.hash === draft.collectionHash);
  const reproducibility = `<details class="lobby-reproducibility"><summary>Reprodutibilidade</summary>${selectedCollection ? `<small class="lobby-pack-identity" data-collection-hash="${escapeHtml(selectedCollection.hash)}">Pack ${escapeHtml(selectedCollection.name)} · hash ${escapeHtml(selectedCollection.hash)}</small>` : ""}<label for="lobby-seed">Seed determinística<input id="lobby-seed" inputmode="numeric" pattern="[0-9]+" value="${escapeHtml(draft.seed)}"></label><p class="lobby-help">A mesma coleção e seed reproduzem a mesma partida.</p></details>`;
  const primaryAction = `<div class="lobby-primary-action"><div class="lobby-actions"><button class="button button-primary" id="start-local-match" type="submit"${collections.length ? "" : " disabled"}>Começar partida local</button><button class="text-link" id="open-lobby-workshop" type="button">Instalar uma coleção</button></div><p class="lobby-status" id="lobby-status" role="status" aria-live="polite"></p></div>`;
  root.innerHTML = `<section class="lobby-screen" data-lobby-state="local"><div class="section-intro"><div><p class="eyebrow">TREINO / LOCAL</p><h2>Prepare uma partida<br><em>no seu dispositivo.</em></h2><p class="client-lede">Este lobby é local: nenhum servidor, código de sala ou jogador online é usado.</p></div><span class="tag tag-green">OFFLINE READY</span></div><form class="lobby-card" id="local-lobby-form">${primaryAction}<label for="lobby-mode">Modo</label><select id="lobby-mode" disabled><option>Treino local</option></select><label for="lobby-collection">Coleção</label><select id="lobby-collection"${collections.length ? "" : " disabled"}>${collectionOptions}</select><div class="lobby-fields"><label for="lobby-players">Jogadores locais<input id="lobby-players" type="number" min="1" max="2" value="${draft.localPlayers}"></label><label for="lobby-bots">Bots<input id="lobby-bots" type="number" min="0" max="7" value="${draft.bots}"></label></div>${reproducibility}</form></section>`;

  if (hasNetworkModes) {
    root.innerHTML = root.innerHTML.replace("Este lobby é local: nenhum servidor, código de sala ou jogador online é usado.", "O modo offline é o padrão; você também pode entrar em uma sala privada ou atravessar o portal público.");
    root.innerHTML = root.innerHTML.replace('<span class="tag tag-green">OFFLINE READY</span></div>', `<span class="tag tag-green">OFFLINE READY</span>${modePicker}</div>`).replace("</form></section>", `</form>${serverCard}${publicCard}</section>`);
  }

  const form = root.querySelector<HTMLFormElement>("#local-lobby-form");
  const collectionInput = root.querySelector<HTMLSelectElement>("#lobby-collection");
  const playersInput = root.querySelector<HTMLInputElement>("#lobby-players");
  const botsInput = root.querySelector<HTMLInputElement>("#lobby-bots");
  const seedInput = root.querySelector<HTMLInputElement>("#lobby-seed");
  const formatLabel = root.ownerDocument.createElement("label");
  formatLabel.htmlFor = "lobby-format";
  formatLabel.append("Formato de treino");
  const formatInput = root.ownerDocument.createElement("select");
  formatInput.id = "lobby-format";
  formatInput.setAttribute("aria-describedby", "lobby-format-help");
  for (const [value, label] of [["duel", "Duelo · 1v1"], ["eight_player", "Arena · 8 assentos"]] as const) {
    const option = root.ownerDocument.createElement("option");
    option.value = value;
    option.textContent = label;
    option.selected = draft.format === value;
    formatInput.appendChild(option);
  }
  formatLabel.appendChild(formatInput);
  const formatHelp = root.ownerDocument.createElement("small");
  formatHelp.id = "lobby-format-help";
  const updateFormatHelp = (): void => {
    formatHelp.textContent = formatInput.value === "eight_player"
      ? "Treino local: você ocupa um assento e sete bots completam a arena."
      : "Treino clássico contra um bot, com a economia e o tabuleiro atuais.";
  };
  updateFormatHelp();
  formatLabel.appendChild(formatHelp);
  const modeLabel = root.querySelector('label[for="lobby-mode"]');
  if (form && modeLabel) form.insertBefore(formatLabel, modeLabel);
  playersInput?.closest(".lobby-fields")?.setAttribute("hidden", "");
  const currentDraft = (): LobbyDraft => ({
    mode: "local",
    format: formatInput.value === "eight_player" ? "eight_player" : "duel",
    collectionHash: collectionInput?.value || null,
    localPlayers: 1,
    bots: formatInput.value === "eight_player" ? 7 : 1,
    seed: /^\d+$/.test(seedInput?.value ?? "") ? seedInput!.value : "42",
  });
  const persist = (): void => writeDraft(currentDraft());
  collectionInput?.addEventListener("change", persist);
  playersInput?.addEventListener("change", persist);
  botsInput?.addEventListener("change", persist);
  seedInput?.addEventListener("input", persist);
  formatInput.addEventListener("change", () => { updateFormatHelp(); persist(); });
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const next = currentDraft();
    writeDraft(next);
    if (!next.collectionHash) return;
    actions.onStart({ ...next, matchId: createLocalMatchId(next.seed, Date.now(), next.format) });
  });
  root.querySelector<HTMLButtonElement>("#open-lobby-workshop")?.addEventListener("click", actions.onOpenWorkshop);

  if (!hasNetworkModes) return;

  const screen = root.querySelector<HTMLElement>(".lobby-screen");
  const localCard = root.querySelector<HTMLElement>("#local-lobby-form");
  const serverCardElement = root.querySelector<HTMLElement>("#local-server-form");
  const publicCardElement = root.querySelector<HTMLElement>("#public-match-form");
  const localMode = root.querySelector<HTMLButtonElement>('[data-lobby-mode="local"]');
  const serverMode = root.querySelector<HTMLButtonElement>('[data-lobby-mode="server"]');
  const publicMode = root.querySelector<HTMLButtonElement>('[data-lobby-mode="public"]');
  const serverUrl = root.querySelector<HTMLInputElement>("#lobby-server-url");
  const identity = root.querySelector<HTMLInputElement>("#lobby-server-identity");
  const opponent = root.querySelector<HTMLInputElement>("#lobby-server-opponent");
  const room = root.querySelector<HTMLInputElement>("#lobby-server-room");
  const status = root.querySelector<HTMLElement>("#server-lobby-status");
  const create = root.querySelector<HTMLButtonElement>("#create-server-room");
  const connect = root.querySelector<HTMLButtonElement>("#connect-server-room");
  const leave = root.querySelector<HTMLButtonElement>("#leave-server-room");
  const resync = root.querySelector<HTMLButtonElement>("#resync-server-room");
  const openMatch = root.querySelector<HTMLButtonElement>("#open-server-match");
  const meta = root.querySelector<HTMLElement>("[data-server-meta]");
  const connection = root.querySelector<HTMLElement>("[data-server-connection]");
  const sequence = root.querySelector<HTMLElement>("[data-server-seq]");
  const publicLogin = root.querySelector<HTMLButtonElement>("#public-login");
  const publicLogout = root.querySelector<HTMLButtonElement>("#public-logout");
  const publicAuthState = root.querySelector<HTMLElement>("#public-auth-state");
  const publicJoin = root.querySelector<HTMLButtonElement>("#public-join-queue");
  const publicLeave = root.querySelector<HTMLButtonElement>("#public-leave-queue");
  const publicOpen = root.querySelector<HTMLButtonElement>("#public-open-match");
  const publicWatch = root.querySelector<HTMLButtonElement>("#public-watch-match");
  const publicMatchId = root.querySelector<HTMLInputElement>("#public-match-id");
  const publicStatus = root.querySelector<HTMLElement>("#public-lobby-status");
  let serverSeq = 0;
  let intentionalClose = false;
  let terminalError = false;
  let serverReady = false;
  let negotiatedCollectionHash = "";
  let isPublicAuthenticated = actions.publicAuthenticated === true;
  let publicQueueTimer: ReturnType<typeof setInterval> | null = null;
  let publicConnectingMatchId = "";
  let publicMatchedId = "";
  let refreshPublicQueue: () => Promise<void> = async () => undefined;
  let connectPublicMatch: (matchId: string, spectator: boolean) => Promise<void> = async () => undefined;
  const setStatus = (message: string, tone = ""): void => {
    if (status) status.textContent = message;
    if (status) status.dataset.statusTone = tone;
  };
  const setMode = (mode: "local" | "server" | "public"): void => {
    const isServer = mode === "server";
    const isPublic = mode === "public";
    if (screen) screen.dataset.lobbyState = mode;
    if (localCard) localCard.hidden = isServer || isPublic;
    if (serverCardElement) serverCardElement.hidden = !isServer;
    if (publicCardElement) publicCardElement.hidden = !isPublic;
    localMode?.classList.toggle("is-active", !isServer && !isPublic);
    serverMode?.classList.toggle("is-active", isServer);
    publicMode?.classList.toggle("is-active", isPublic);
    localMode?.setAttribute("aria-pressed", String(!isServer && !isPublic));
    serverMode?.setAttribute("aria-pressed", String(isServer));
    publicMode?.setAttribute("aria-pressed", String(isPublic));
    if (publicQueueTimer) clearInterval(publicQueueTimer);
    publicQueueTimer = null;
    if (isPublic && isPublicAuthenticated && actions.onPublicQueueStatus) {
      void refreshPublicQueue();
      publicQueueTimer = setInterval(() => { void refreshPublicQueue(); }, 5_000);
    }
  };
  const setPublicStatus = (message: string, tone = ""): void => {
    if (publicStatus) {
      publicStatus.textContent = message;
      publicStatus.dataset.statusTone = tone;
    }
  };
  const applyPublicAuthState = (authenticated: boolean): void => {
    isPublicAuthenticated = authenticated;
    if (publicLogin) {
      publicLogin.hidden = authenticated;
      publicLogin.disabled = !actions.publicConfigured || authenticated;
    }
    if (publicLogout) publicLogout.hidden = !authenticated;
    if (publicJoin) publicJoin.disabled = !actions.publicConfigured || !authenticated || Boolean(publicMatchedId);
    if (publicWatch) publicWatch.disabled = !actions.publicConfigured || !authenticated;
    if (publicAuthState) publicAuthState.textContent = authenticated ? "Conta conectada" : "Entre para jogar online";
  };
  const applyPublicQueueStatus = (queue: PublicQueueStatus): void => {
    if (queue.status === "matched" && queue.matchId) {
      publicMatchedId = queue.matchId;
      if (publicMatchId && !publicMatchId.value) publicMatchId.value = queue.matchId;
      if (publicJoin) publicJoin.disabled = true;
      if (publicLeave) publicLeave.hidden = true;
      if (publicOpen) publicOpen.hidden = false;
      setPublicStatus(`Arena pronta. Você entrou no assento ${(queue.playerId ?? 0) + 1} de 8.`, "success");
    } else if (queue.status === "queued") {
      publicMatchedId = "";
      if (publicJoin) publicJoin.disabled = true;
      if (publicLeave) publicLeave.hidden = false;
      if (publicOpen) publicOpen.hidden = true;
      setPublicStatus(queue.position ? `Na fila global · posição ${queue.position}. Procurando outros jogadores…` : "Na fila global · procurando outros jogadores…", "success");
    } else {
      publicMatchedId = "";
      if (publicJoin) publicJoin.disabled = !actions.publicConfigured || !isPublicAuthenticated;
      if (publicLeave) publicLeave.hidden = true;
      if (publicOpen) publicOpen.hidden = true;
      setPublicStatus("Você não está na fila. O pareamento público precisa de oito jogadores.");
    }
  };
  refreshPublicQueue = async (): Promise<void> => {
    if (!isPublicAuthenticated || !actions.onPublicQueueStatus) return;
    try {
      applyPublicQueueStatus(await actions.onPublicQueueStatus());
    } catch (error) {
      setPublicStatus(error instanceof Error ? error.message : String(error), "warning");
    }
  };
  connectPublicMatch = async (matchId: string, spectator: boolean): Promise<void> => {
    const normalizedMatchId = matchId.trim();
    if (!normalizedMatchId || publicConnectingMatchId === normalizedMatchId || !actions.onPublicConnectMatch || !actions.onOpenPublicMatch) return;
    publicConnectingMatchId = normalizedMatchId;
    if (publicOpen) publicOpen.disabled = true;
    if (publicWatch) publicWatch.disabled = true;
    setPublicStatus(spectator ? "Abrindo uma conexão de espectador…" : "Conectando à arena pública…");
    const handlers: LocalClientHandlers = {
      onOpen: () => setPublicStatus("Canal seguro aberto · validando a partida…"),
      onMessage: (message) => {
        if (message.type === "hello_accepted") setPublicStatus(spectator ? "Conectado como espectador · visão atrasada em uma rodada." : `Conectado ao assento ${message.player_id + 1} · aguardando o estado da arena.`, "success");
        else if (message.type === "resync_snapshot") setPublicStatus(`Estado público sincronizado · sequência ${message.server_seq}.`, "success");
        else if (message.type === "match_update") setPublicStatus(`Arena atualizada · sequência ${message.server_seq}.`, "success");
        else if (message.type === "match_ended") setPublicStatus("A arena pública foi concluída.", "success");
        else setPublicStatus(message.message, message.retryable ? "warning" : "error");
      },
      onError: (error) => setPublicStatus(`Conexão pública: ${error.message}`, error.retryable ? "warning" : "error"),
      onClose: () => setPublicStatus("Conexão pública encerrada.", "warning"),
    };
    try {
      const client = await actions.onPublicConnectMatch(normalizedMatchId, spectator, handlers);
      actions.onOpenPublicMatch(normalizedMatchId, client, spectator);
    } catch (error) {
      setPublicStatus(error instanceof Error ? error.message : String(error), "error");
      if (publicOpen) publicOpen.disabled = false;
      if (publicWatch) publicWatch.disabled = !actions.publicConfigured || !isPublicAuthenticated;
    } finally {
      publicConnectingMatchId = "";
    }
  };
  applyPublicAuthState(isPublicAuthenticated);
  void actions.publicAuthReady?.then((auth) => {
    applyPublicAuthState(auth.authenticated);
    if (auth.error) setPublicStatus(auth.error, "error");
    if (auth.authenticated && screen?.dataset.lobbyState === "public" && actions.onPublicQueueStatus) {
      void refreshPublicQueue();
      if (!publicQueueTimer) publicQueueTimer = setInterval(() => { void refreshPublicQueue(); }, 5_000);
    }
  }).catch((error: unknown) => setPublicStatus(error instanceof Error ? error.message : String(error), "error"));
  const input = (requiresRoom: boolean): LocalServerInput | null => {
    const collectionHash = collectionInput?.value || "";
    const roomId = room?.value.trim() ?? "";
    const missingCollection = !requiresRoom && !collectionHash;
    const missingOpponent = !requiresRoom && !opponent?.value.trim();
    if (missingCollection || !serverUrl?.value.trim() || !identity?.value.trim() || missingOpponent || (requiresRoom && !roomId)) {
      setStatus(requiresRoom ? "Informe servidor, sua identidade e o código da sala." : "Informe servidor, identidades e uma coleção instalada.", "error");
      return null;
    }
    return { baseUrl: serverUrl.value.trim(), identity: identity.value.trim(), opponentId: opponent?.value.trim() ?? "", roomId, collectionHash };
  };
  const setBusy = (busy: boolean): void => {
    if (create) create.disabled = busy || collections.length === 0;
    if (connect) connect.disabled = busy;
  };
  const handlers: LocalClientHandlers = {
    onOpen: () => setStatus("Socket aberto; validando versões e identidade…"),
    onMessage: (message) => {
      if ("server_seq" in message) {
        serverSeq = message.server_seq;
        if (sequence) sequence.textContent = `seq ${serverSeq}`;
      }
      if (message.type === "hello_accepted") {
        if (connection) connection.textContent = `Conectado · jogador ${message.player_id + 1}`;
        if (meta) meta.hidden = false;
            if (leave) leave.disabled = false;
            if (resync) resync.disabled = false;
            if (openMatch) openMatch.hidden = true;
            setStatus(`Sala ${message.match_id} conectada. ${message.player_id === 0 ? "Aguardando a segunda identidade." : "Você entrou como segundo jogador."}`, "success");
          } else if (message.type === "match_update") setStatus(`Atualização autoritativa recebida · sequência ${message.server_seq}.`, "success");
          else if (message.type === "resync_snapshot") { serverReady = true; if (openMatch) openMatch.hidden = false; setStatus(`Estado sincronizado na sequência ${message.server_seq}.`, "success"); }
      else if (message.type === "match_ended") setStatus("A partida foi encerrada pelo servidor local.", "success");
      else { terminalError = true; setStatus(message.message, message.retryable ? "warning" : "error"); }
    },
    onError: (error) => { terminalError = true; setStatus(`Falha no servidor local: ${error.message}`, error.retryable ? "warning" : "error"); },
    onClose: () => { if (connection) connection.textContent = "Desconectado"; if (leave) leave.disabled = true; if (resync) resync.disabled = true; if (intentionalClose) { intentionalClose = false; return; } if (!terminalError) setStatus("Conexão encerrada. Você pode tentar novamente.", "warning"); },
  };
  localMode?.addEventListener("click", () => setMode("local"));
  serverMode?.addEventListener("click", () => setMode("server"));
  publicMode?.addEventListener("click", () => setMode("public"));
  publicLogin?.addEventListener("click", () => {
    if (!actions.onPublicLogin) return;
    setPublicStatus("Abrindo o provedor de identidade…");
    void actions.onPublicLogin().catch((error: unknown) => setPublicStatus(error instanceof Error ? error.message : String(error), "error"));
  });
  publicLogout?.addEventListener("click", () => {
    void actions.onPublicLeaveQueue?.().catch(() => undefined);
    actions.onPublicLogout?.();
    applyPublicAuthState(false);
    publicMatchedId = "";
    setPublicStatus("Você saiu da conta ABU.");
  });
  publicJoin?.addEventListener("click", () => {
    if (!actions.onPublicJoinQueue || !isPublicAuthenticated) return;
    publicJoin.disabled = true;
    setPublicStatus("Entrando na fila global de oito jogadores…");
    void actions.onPublicJoinQueue().then(applyPublicQueueStatus).catch((error: unknown) => {
      setPublicStatus(error instanceof Error ? error.message : String(error), "error");
      publicJoin.disabled = !actions.publicConfigured || !isPublicAuthenticated;
    });
  });
  publicLeave?.addEventListener("click", () => {
    if (!actions.onPublicLeaveQueue) return;
    publicLeave.disabled = true;
    void actions.onPublicLeaveQueue().then(() => {
      applyPublicQueueStatus({ status: "idle", matchId: null, playerId: null, position: null });
      setPublicStatus("Você saiu da fila.");
    }).catch((error: unknown) => setPublicStatus(error instanceof Error ? error.message : String(error), "error"))
      .finally(() => { if (publicLeave) publicLeave.disabled = false; });
  });
  publicOpen?.addEventListener("click", () => {
    if (publicMatchedId) void connectPublicMatch(publicMatchedId, false);
  });
  publicWatch?.addEventListener("click", () => {
    const matchId = publicMatchId?.value.trim() ?? "";
    if (!matchId) {
      setPublicStatus("Informe o código da partida para assistir.", "warning");
      publicMatchId?.focus();
      return;
    }
    void connectPublicMatch(matchId, true);
  });
  if (hasServerTransport && searchParams?.get("mode") === "server") {
    setMode("server");
  }
  if (hasPublicTransport && searchParams?.get("mode") === "public") setMode("public");
  if (isPublicAuthenticated && !hasPublicTransport) setPublicStatus("Conta conectada.", "success");
  create?.addEventListener("click", () => {
    const serverInput = input(false);
    if (!serverInput || !actions.onCreateServerRoom) return;
    setBusy(true); setStatus("Criando sala no servidor local…");
    void actions.onCreateServerRoom(serverInput).then((created) => {
      if (room) room.value = created.roomId;
      negotiatedCollectionHash = created.modHash;
      return actions.onConnectServerRoom?.({ ...serverInput, roomId: created.roomId, collectionHash: created.modHash }, handlers);
    }).then(() => setStatus("Sala criada. Aguardando a conexão ser aceita…", "success"))
      .catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), "error"))
      .finally(() => setBusy(false));
  });
  connect?.addEventListener("click", () => {
    const serverInput = input(true);
    if (!serverInput || !actions.onConnectServerRoom) return;
    setBusy(true); setStatus("Conectando ao servidor local…");
    void actions.onConnectServerRoom(serverInput, handlers)
      .then((modHash) => { negotiatedCollectionHash = modHash || serverInput.collectionHash; })
      .catch((error: unknown) => setStatus(error instanceof Error ? error.message : String(error), "error"))
      .finally(() => setBusy(false));
  });
  leave?.addEventListener("click", () => { intentionalClose = true; serverReady = false; actions.onLeaveServerRoom?.(); if (connection) connection.textContent = "Desconectado"; if (meta) meta.hidden = true; if (openMatch) openMatch.hidden = true; setStatus("Você saiu da sala local.", "success"); });
  resync?.addEventListener("click", () => {
    const serverInput = input(true);
    if (!serverInput) return;
    actions.onResyncServerRoom?.(serverInput.roomId, serverSeq);
    setStatus(`Solicitando estado após a sequência ${serverSeq}…`);
  });
  openMatch?.addEventListener("click", () => {
    if (!serverReady || !actions.onOpenServerMatch) return;
    const serverInput = input(true);
    if (serverInput) actions.onOpenServerMatch({ ...serverInput, collectionHash: negotiatedCollectionHash || serverInput.collectionHash });
  });
  return () => {
    if (publicQueueTimer) clearInterval(publicQueueTimer);
    publicQueueTimer = null;
  };
}
