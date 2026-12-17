import type { MatchSnapshot, PluginBundle } from "../types.ts";
import { computeTraits } from "../traits.ts";
import { append, makeElement, replaceChildrenPreservingFocus, setStyle } from "./dom.ts";
import type { GameState } from "./onboarding.ts";
import { icon } from "../app/icons.ts";
import { narutoCollectionMarkMarkup, traitIconMarkup } from "./trait-icons.ts";

export function tacticalPhase(phase: MatchSnapshot["phase"]): { label: string; state: "planning" | "combat" | "result"; nextAction: string } {
  if (phase === "shop") return { label: "Planejamento", state: "planning", nextAction: "Compre ou posicione uma unidade." };
  if (phase === "combat") return { label: "Combate", state: "combat", nextAction: "Acompanhe o confronto no campo." };
  return { label: "Fim de partida", state: "result", nextAction: "Revise o resultado ou exporte o replay." };
}

export function displayedPhase(phase: MatchSnapshot["phase"], presentationActive: boolean): MatchSnapshot["phase"] {
  return presentationActive ? "combat" : phase;
}

export function resolveNextAction(
  phase: MatchSnapshot["phase"],
  fallback: string,
  contextual?: string,
): string {
  const contextualAction = contextual?.trim();
  return contextualAction || fallback || tacticalPhase(phase).nextAction;
}

function phaseLabel(phase: MatchSnapshot["phase"]): string {
  return tacticalPhase(phase).label;
}

export type ReplayHudState = { busy: boolean; message: string; error: boolean };
export type ReplayHudActions = {
  onExport: () => void;
  onImport: (file: File) => void;
  onCopyHash: () => void;
};

export type FlowHudState = { gameState: GameState; feedback?: string; nextAction?: string; displayPhase?: MatchSnapshot["phase"]; spectator?: boolean };

export function renderTopBar(
  el: HTMLElement,
  snap: MatchSnapshot,
  bundle: PluginBundle,
  humanGold: number,
  humanHp: number,
  humanLevel: number,
  replay?: { state: ReplayHudState; actions: ReplayHudActions },
  flow?: FlowHudState,
): void {
  const documentRef = el.ownerDocument;
  const visiblePhase = flow?.displayPhase ?? snap.phase;
  const phase = flow?.displayPhase ? tacticalPhase(flow.displayPhase) : tacticalPhase(snap.phase);
  replaceChildrenPreservingFocus(el, () => {
    const fragment = documentRef.createDocumentFragment();
    const brand = makeElement(documentRef, "div", "brand");
    const packLabel = makeElement(documentRef, "span", "brand-pack");
    if (bundle.manifest.id === "naruto-shinobi") {
      const mark = makeElement(documentRef, "span", "brand-pack-mark");
      mark.innerHTML = narutoCollectionMarkMarkup;
      mark.setAttribute("aria-hidden", "true");
      append(packLabel, mark, documentRef.createTextNode(`Pack · ${bundle.manifest.name}`));
    } else {
      packLabel.textContent = `Pack · ${bundle.manifest.name}`;
    }
    append(
      brand,
      makeElement(documentRef, "strong", "brand-wordmark", "ABU"),
      packLabel,
    );
    append(fragment, brand);
    const stage = makeElement(documentRef, "div", "stage");
    stage.dataset.combatPhase = visiblePhase;
    stage.dataset.combatEventCount = String(snap.combat_events?.length ?? 0);
    append(stage, documentRef.createTextNode("Rodada "), makeElement(documentRef, "em", undefined, snap.round), documentRef.createTextNode(` · ${phaseLabel(visiblePhase)}`));
    if (flow) {
      const state = makeElement(documentRef, "span", "game-state-chip", flow.gameState);
      state.dataset.gameState = flow.gameState;
      state.setAttribute("aria-label", `Estado: ${flow.gameState}`);
      append(stage, documentRef.createTextNode(" "), state);
    }
    append(fragment, stage);
    const phaseAction = makeElement(documentRef, "p", "phase-action-rail", resolveNextAction(visiblePhase, phase.nextAction, flow?.nextAction));
    phaseAction.dataset.tacticalState = phase.state;
    phaseAction.setAttribute("role", "status");
    phaseAction.setAttribute("aria-live", "polite");
    append(fragment, phaseAction);
    const economy = makeElement(documentRef, "div", "eco-cluster");
    if (flow?.spectator) {
      economy.setAttribute("aria-label", "Modo espectador");
      const stat = makeElement(documentRef, "div", "eco-stat spectator-state");
      append(stat, makeElement(documentRef, "span", "lbl", "Modo de acesso"), makeElement(documentRef, "span", "val", "Espectador"));
      append(economy, stat);
    } else {
      economy.setAttribute("aria-label", "Economia e vida");
      for (const [className, iconName, label, value] of [["gold", "gold", "Ouro", humanGold], ["hp", "health", "Vida", humanHp], ["lvl", "shield", "Nível", humanLevel]] as const) {
        const stat = makeElement(documentRef, "div", `eco-stat ${className}`);
        stat.title = label;
        const glyph = makeElement(documentRef, "span", "eco-icon");
        glyph.innerHTML = icon(iconName);
        append(stat, glyph, makeElement(documentRef, "span", "lbl", label), makeElement(documentRef, "span", "val", value));
        append(economy, stat);
      }
    }
    append(fragment, economy);
    if (replay) {
      const utilities = makeElement(documentRef, "details", "replay-utilities");
      const summary = makeElement(documentRef, "summary", undefined, "Ferramentas da partida");
      append(utilities, summary);
      const controls = makeElement(documentRef, "div", "replay-controls");
      const exportButton = makeElement(documentRef, "button", "btn-tft tactical-button", "Exportar replay");
      exportButton.type = "button";
      exportButton.setAttribute("data-replay-action", "export");
      exportButton.disabled = replay.state.busy;
      exportButton.addEventListener("click", replay.actions.onExport);
      const importButton = makeElement(documentRef, "button", "btn-tft tactical-button", "Importar replay");
      importButton.type = "button";
      importButton.setAttribute("data-replay-action", "import");
      importButton.disabled = replay.state.busy;
      const file = makeElement(documentRef, "input");
      file.type = "file";
      file.accept = ".json,application/json";
      file.hidden = true;
      file.setAttribute("aria-label", "Arquivo de replay");
      importButton.addEventListener("click", () => file.click());
      file.addEventListener("change", () => {
        const selected = file.files?.[0];
        if (selected) replay.actions.onImport(selected);
        file.value = "";
      });
      const copyButton = makeElement(documentRef, "button", "btn-tft tactical-button", "Copiar hash");
      copyButton.type = "button";
      copyButton.setAttribute("data-replay-action", "copy-hash");
      copyButton.disabled = replay.state.busy;
      copyButton.addEventListener("click", replay.actions.onCopyHash);
      const hash = makeElement(documentRef, "span", "replay-hash", `Hash: ${String(snap.state_hash)}`);
      hash.setAttribute("data-replay-hash", String(snap.state_hash));
      append(controls, exportButton, importButton, file, copyButton, hash);
      if (replay.state.message) {
        const status = makeElement(documentRef, "span", "replay-status", replay.state.message);
        status.setAttribute("role", replay.state.error ? "alert" : "status");
        status.setAttribute("aria-live", replay.state.error ? "assertive" : "polite");
        status.setAttribute("aria-atomic", "true");
        append(controls, status);
      }
      append(utilities, controls);
      append(fragment, utilities);
    }
    if (flow?.feedback || flow?.nextAction) {
      const status = makeElement(documentRef, "p", "hud-flow-status");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      if (flow.feedback) append(status, makeElement(documentRef, "strong", undefined, flow.feedback));
      if (flow.nextAction) append(status, documentRef.createTextNode(`${flow.feedback ? " · " : ""}Próxima ação: ${flow.nextAction}`));
      append(fragment, status);
    }
    return fragment;
  });
}

export function renderTraits(el: HTMLElement, snap: MatchSnapshot, bundle: PluginBundle): void {
  const documentRef = el.ownerDocument;
  replaceChildrenPreservingFocus(el, () => {
    const fragment = documentRef.createDocumentFragment();
    append(fragment, makeElement(documentRef, "h3", "panel-title", "Sinergias"));
    const traits = computeTraits(snap.players[0], bundle);
    if (traits.length === 0) {
      const empty = makeElement(documentRef, "p", "trait-empty-message", "Coloque unidades no tabuleiro para ativar traits.");
      append(fragment, empty);
      return fragment;
    }
    for (const trait of traits) {
      const on = trait.activeTier.length > 0;
      const row = makeElement(documentRef, "div", `trait-row tactical-card${on ? " active" : ""}`);
      const initials = trait.def.name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();
      const iconMarkup = traitIconMarkup(trait.def.id);
      const traitMark = makeElement(documentRef, "div", "trait-icon", iconMarkup ? "" : initials);
      traitMark.dataset.traitId = trait.def.id;
      if (iconMarkup) traitMark.innerHTML = iconMarkup;
      traitMark.setAttribute("aria-hidden", "true");
      const meta = makeElement(documentRef, "div", "trait-meta");
      const next = trait.nextAt != null ? ` / ${trait.nextAt}` : "";
      append(meta, makeElement(documentRef, "div", "trait-name", trait.def.name), makeElement(documentRef, "div", "trait-count", `${trait.count}${next}${on ? " · ATIVO" : ""}`));
      append(row, traitMark, meta);
      append(fragment, row);
    }
    return fragment;
  });
}

export function renderFoes(el: HTMLElement, snap: MatchSnapshot, localPlayerId = 0, eightPlayer = false, hidePrivateEconomy = false): void {
  el.classList.toggle("eight-player", eightPlayer);
  const documentRef = el.ownerDocument;
  replaceChildrenPreservingFocus(el, () => {
    const fragment = documentRef.createDocumentFragment();
    append(fragment, makeElement(documentRef, "h3", "panel-title", "Jogadores"));
    const maxHp = 20;
    snap.players.forEach((player, index) => {
        const eliminated = player.hp <= 0;
        const label = player.player_id === localPlayerId ? "Você" : eightPlayer ? `Jogador ${player.player_id + 1}` : "Oponente";
        const pct = Math.max(0, Math.min(100, (player.hp / maxHp) * 100));
        const card = makeElement(documentRef, "div", `foe-card tactical-card${player.player_id === localPlayerId ? " you" : ""}${eliminated ? " eliminated" : ""}`);
      append(card, makeElement(documentRef, "div", "name", label));
      const hpBar = makeElement(documentRef, "div", "hp-bar");
      hpBar.setAttribute("role", "progressbar");
      hpBar.setAttribute("aria-label", `${label}: vida`);
      hpBar.setAttribute("aria-valuemin", "0");
      hpBar.setAttribute("aria-valuemax", String(maxHp));
      hpBar.setAttribute("aria-valuenow", String(Math.max(0, player.hp)));
      const fill = makeElement(documentRef, "i");
      setStyle(fill, { width: `${pct}%` });
      append(hpBar, fill);
        const publicStats = hidePrivateEconomy ? `${player.hp} HP` : `${player.hp} HP · Nv ${player.level} · ${player.gold} ouro`;
        append(card, hpBar, makeElement(documentRef, "div", "hp-num", `${eliminated ? "Eliminado · " : ""}${publicStats}`));
      append(fragment, card);
    });
    return fragment;
  });
}
