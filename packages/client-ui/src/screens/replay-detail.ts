import type { CollectionRecord, ReplayRecord } from "../app/store.ts";
import { DEFAULT_COLLECTION_METADATA } from "../app/persistence.ts";

export type ReplayResolution =
  | { status: "not-found"; replayId: string }
  | { status: "incompatible"; replayId: string; replay: ReplayRecord; packHash: string | null; reason: string }
  | { status: "ready"; replayId: string; replay: ReplayRecord; packHash: string; collection: CollectionRecord; payload: string };

export type ReplayDetailActions = {
  onReplay: (replayId: string) => void;
  onReview?: (replayId: string) => void;
  onInstallPack?: (packHash: string, replayId: string) => void;
  onBack?: () => void;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

function resultLabel(result: ReplayRecord["result"]): string { return result === "victory" ? "VITÓRIA" : result === "defeat" ? "DERROTA" : result === "draw" ? "EMPATE" : "EM ABERTO"; }
function resultClass(result: ReplayRecord["result"]): string { return result === "victory" ? "win" : result === "defeat" ? "loss" : result; }
function replayDuration(value: string): string {
  const normalized = value.trim().toLowerCase();
  return !normalized || normalized === "local" || normalized === "arquivo" ? "Não registrada" : value;
}

/** Resolve a persisted replay by ID and bind it to its exact local pack/payload. */
export function resolveReplayDetail(replayId: string, replays: ReplayRecord[], collections: CollectionRecord[]): ReplayResolution {
  const replay = replays.find((entry) => entry.id === replayId);
  if (!replay) return { status: "not-found", replayId };
  const packHash = replay.packHash ?? null;
  const installed = packHash ? collections.find((entry) => entry.hash.toLowerCase() === packHash.toLowerCase()) : undefined;
  const collection = installed ?? (packHash?.toLowerCase() === DEFAULT_COLLECTION_METADATA.hash
    ? { id: DEFAULT_COLLECTION_METADATA.id, name: DEFAULT_COLLECTION_METADATA.name, version: DEFAULT_COLLECTION_METADATA.version, units: DEFAULT_COLLECTION_METADATA.units, traits: DEFAULT_COLLECTION_METADATA.traits, hash: DEFAULT_COLLECTION_METADATA.hash, status: "ready" as const }
    : undefined);
  if (!packHash || !collection) return { status: "incompatible", replayId, replay, packHash, reason: "O pack exato deste replay não está instalado neste navegador." };
  if (!replay.payload) return { status: "incompatible", replayId, replay, packHash, reason: "O payload validado deste replay não está disponível localmente." };
  return { status: "ready", replayId, replay, packHash, collection, payload: replay.payload };
}

function renderNotFound(root: HTMLElement, replayId: string): void {
  root.innerHTML = `<section class="empty-state compact" data-replay-state="not-found" data-status-code="404" data-replay-id="${escapeHtml(replayId)}" role="status"><span class="empty-state-mark">REPLAY / 404</span><h2>Esse replay não está disponível.</h2><p>O ID solicitado não existe no histórico local deste navegador.</p><a class="button button-primary" href="/app/replays" data-route="/app/replays">Voltar aos replays</a></section>`;
}

function renderIncompatible(root: HTMLElement, resolution: Extract<ReplayResolution, { status: "incompatible" }>, actions: ReplayDetailActions): void {
  const hash = resolution.packHash ?? "";
  root.innerHTML = `<section class="empty-state compact" data-replay-state="incompatible" data-replay-id="${escapeHtml(resolution.replayId)}" data-pack-hash="${escapeHtml(hash)}" role="alert"><span class="empty-state-mark">REPLAY / PACK</span><h2>Não foi possível abrir este replay.</h2><p>${escapeHtml(resolution.reason)}</p><p class="muted">Coleção esperada: <code>${escapeHtml(hash || "não informada")}</code></p><div class="hero-actions">${hash ? `<button class="button button-primary" type="button" data-install-pack>Instalar pack exato</button>` : ""}<a class="text-link" href="/app/replays" data-route="/app/replays">Voltar aos replays</a></div></section>`;
  root.querySelector<HTMLButtonElement>("[data-install-pack]")?.addEventListener("click", () => actions.onInstallPack?.(hash, resolution.replayId));
  root.querySelector<HTMLAnchorElement>('[data-route="/app/replays"]')?.addEventListener("click", (event) => { if (actions.onBack) { event.preventDefault(); actions.onBack(); } });
}

function renderReady(root: HTMLElement, resolution: Extract<ReplayResolution, { status: "ready" }>, actions: ReplayDetailActions): void {
  const replay = resolution.replay;
  const statusClass = resultClass(replay.result);
  const replayId = encodeURIComponent(replay.id);
  const roundLabel = replay.result === "unfinished" ? "Última rodada" : "Rodada final";
  const duration = replayDuration(replay.duration);
  root.innerHTML = `<section class="replay-detail-screen" data-replay-state="ready" data-replay-id="${escapeHtml(replay.id)}" data-pack-hash="${escapeHtml(resolution.packHash)}" data-payload-resolved="true"><header class="replay-detail-hero"><div><p class="eyebrow">HISTÓRICO / REPLAY</p><h2>${escapeHtml(replay.name)}</h2><p class="client-lede">Revise o resultado desta partida ou volte ao campo com a coleção ${escapeHtml(resolution.collection.name)}.</p></div><span class="tag tag-${statusClass === "win" ? "green" : statusClass === "loss" ? "amber" : "muted"}" aria-label="Resultado: ${resultLabel(replay.result)}">${resultLabel(replay.result)}</span></header><section class="replay-summary" aria-label="Resumo do replay"><div class="replay-stat${duration === "Não registrada" ? " is-unavailable" : ""}"><span>Duração</span><strong>${escapeHtml(duration)}</strong></div><div class="replay-stat"><span>${roundLabel}</span><strong>${replay.round > 0 ? replay.round : "—"}</strong></div></section><p class="replay-validation" data-replay-validated="${replay.replayValidated === true ? "true" : "false"}">${replay.replayValidated === true ? "Replay validado nesta instalação." : "Este replay ainda não passou pela validação nesta instalação."}</p><details class="replay-verification"><summary>Dados verificáveis</summary><dl><div><dt>ID do replay</dt><dd><code>${escapeHtml(replay.id)}</code></dd></div><div><dt>Hash do resultado</dt><dd><code>${escapeHtml(replay.hash)}</code></dd></div><div><dt>Hash da coleção</dt><dd><code>${escapeHtml(resolution.packHash)}</code></dd></div><div><dt>Dados da partida</dt><dd>${resolution.payload ? "Disponíveis nesta instalação" : "Não disponíveis nesta instalação"}</dd></div></dl></details><nav class="replay-detail-actions" aria-label="Ações do replay"><button class="button button-quiet" type="button" data-replay-review>Ver replay</button><a class="button button-primary" href="/app/match/${replayId}" data-replay-link>Jogar novamente</a><a class="text-link" href="/app/replays" data-route="/app/replays">Voltar aos replays</a></nav></section>`;
  root.querySelector<HTMLButtonElement>("[data-replay-review]")?.addEventListener("click", () => actions.onReplay(replay.id));
  root.querySelector<HTMLAnchorElement>("[data-replay-link]")?.addEventListener("click", (event) => { event.preventDefault(); actions.onReplay(replay.id); });
  root.querySelector<HTMLAnchorElement>('[data-route="/app/replays"]')?.addEventListener("click", (event) => { if (actions.onBack) { event.preventDefault(); actions.onBack(); } });
}

export function renderReplayDetail(root: HTMLElement, replayOrResolution: ReplayRecord | ReplayResolution | undefined, actions: ReplayDetailActions): void {
  if (!replayOrResolution) return renderNotFound(root, "unknown");
  if ("status" in replayOrResolution) {
    if (replayOrResolution.status === "not-found") return renderNotFound(root, replayOrResolution.replayId);
    if (replayOrResolution.status === "incompatible") return renderIncompatible(root, replayOrResolution, actions);
    return renderReady(root, replayOrResolution, actions);
  }
  const packHash = replayOrResolution.packHash ?? replayOrResolution.hash;
  return renderReady(root, { status: "ready", replayId: replayOrResolution.id, replay: replayOrResolution, packHash, collection: { id: replayOrResolution.collectionId, name: replayOrResolution.collectionName, version: "local", units: 0, traits: 0, hash: packHash, status: "ready" }, payload: replayOrResolution.payload ?? "" }, actions);
}
