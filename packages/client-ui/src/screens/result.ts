import type { ReplayRecord } from "../app/store.ts";

export type ResultViewModel = {
  matchId: string;
  replayId: string;
  outcome: ReplayRecord["result"];
  winner: string;
  damage: number | null;
  survivors: number | null;
  traits: string[];
  replayValidated: boolean;
  packHash?: string;
};

export type ResultActions = {
  onReview: (replayId: string) => void;
  onReplay: (replayId: string) => void;
  onBack: () => void;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

function outcomeLabel(outcome: ReplayRecord["result"]): string {
  return outcome === "victory" ? "Vitória" : outcome === "defeat" ? "Derrota" : outcome === "draw" ? "Empate" : "Partida em aberto";
}

export function resultFromReplay(replay: ReplayRecord): ResultViewModel {
  return {
    matchId: replay.id,
    replayId: replay.id,
    outcome: replay.result,
    winner: replay.winner ?? (replay.result === "victory" ? "Você venceu" : replay.result === "defeat" ? "Oponente venceu" : replay.result === "draw" ? "Partida empatada" : "Resultado ainda não definido"),
    damage: replay.damage ?? null,
    survivors: replay.survivors ?? null,
    traits: replay.traits ? [...replay.traits] : [],
    replayValidated: replay.replayValidated === true,
    packHash: replay.packHash,
  };
}

export function renderResult(root: HTMLElement, result: ResultViewModel | undefined, actions: ResultActions): void {
  if (!result) {
    root.innerHTML = `<section class="empty-state compact" data-result-state="not-found" data-status-code="404" role="status"><span class="empty-state-mark">RESULTADO / 404</span><h2>Esse resultado não está disponível.</h2><p>A partida solicitada não existe no histórico local deste navegador.</p><a class="button button-primary" href="/app/replays" data-route="/app/replays">Voltar aos replays</a></section>`;
    return;
  }
  const damageMissing = result.damage === null;
  const survivorsMissing = result.survivors === null;
  const damage = damageMissing ? "Não registrado" : String(result.damage);
  const survivors = survivorsMissing ? "Não registrado" : String(result.survivors);
  const traits = result.traits.length ? result.traits.map((trait) => `<li>${escapeHtml(trait)}</li>`).join("") : "<li>Nenhum traço registrado</li>";
  root.innerHTML = `<section class="result-screen" data-result-state="ready" data-outcome="${escapeHtml(result.outcome)}" data-match-id="${escapeHtml(result.matchId)}" data-replay-id="${escapeHtml(result.replayId)}"><header class="result-hero result-hero--${escapeHtml(result.outcome)}"><p class="eyebrow">FIM DE PARTIDA</p><h2>${outcomeLabel(result.outcome)}</h2><p class="result-winner" data-winner>${escapeHtml(result.winner)}</p></header><section class="result-summary" aria-label="Resumo da partida"><div class="result-stat${damageMissing ? " is-unavailable" : ""}" data-missing="${damageMissing}"><span>Dano causado</span><strong>${escapeHtml(damage)}</strong></div><div class="result-stat${survivorsMissing ? " is-unavailable" : ""}" data-missing="${survivorsMissing}"><span>Sobreviventes</span><strong>${escapeHtml(survivors)}</strong></div><div class="result-stat"><span>Traços</span><strong>${result.traits.length ? result.traits.length : "—"}</strong></div></section><section class="result-traits"><h3>Traços da sua equipe</h3><ul>${traits}</ul></section><p class="replay-validation" data-replay-validated="${result.replayValidated ? "true" : "false"}">${result.replayValidated ? "Replay validado nesta instalação." : "Replay ainda não foi validado nesta instalação."}</p><nav class="result-actions" aria-label="Ações do resultado"><button class="button button-quiet" type="button" data-result-review>Ver replay</button><button class="button button-primary" type="button" data-result-replay>Jogar novamente</button><button class="text-link" type="button" data-result-back>Voltar aos replays</button></nav></section>`;
  root.querySelector<HTMLButtonElement>("[data-result-review]")?.addEventListener("click", () => actions.onReview(result.replayId));
  root.querySelector<HTMLButtonElement>("[data-result-replay]")?.addEventListener("click", () => actions.onReplay(result.replayId));
  root.querySelector<HTMLButtonElement>("[data-result-back]")?.addEventListener("click", actions.onBack);
}
