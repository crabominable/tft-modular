import type { PlayerSnapshot, PluginBundle } from "../types.ts";
import { COST_COLORS } from "../types.ts";
import { append, isActivationKey, makeElement, replaceChildrenPreservingFocus, setSafeObjectUrlAttribute, setSafeUrlAttribute, setStyle } from "./dom.ts";
import { fallbackArtVariant } from "./visual.ts";
import { icon } from "../app/icons.ts";
import type { PinnedUnitSprite } from "./assets.ts";

export type BoardHandlers = {
  onSelectBench: (instanceId: number) => void;
  onSelectCell: (x: number, y: number, instanceId?: number) => void;
  onSell?: (instanceId: number) => void;
};

export function boardCapacityLabel(boardCount: number, level: number): string {
  return `Seu campo ${boardCount}/${level}`;
}

export function benchCapacityLabel(benchCount: number): string {
  return `Reservas ${benchCount}/9`;
}

export function boardDecisionState(input: { phase: string; selected: "board" | "bench" | null; boardCount: number; level: number; occupied: boolean }): { selected: boolean; legalTarget: boolean; label: string } {
  const legalTarget = input.phase === "shop" && input.selected != null && !input.occupied && (input.selected === "board" || input.boardCount < input.level);
  return { selected: input.occupied && input.selected === "board", legalTarget, label: legalTarget ? "Colocar unidade" : input.occupied ? "Unidade" : "Vazio" };
}

function normalizedStar(star: number | undefined): 1 | 2 | 3 {
  return star === 2 || star === 3 ? star : 1;
}

function starLabel(star: number | undefined): string {
  return "★".repeat(normalizedStar(star));
}

function starDescription(star: number | undefined): string {
  const value = normalizedStar(star);
  return `${value} ${value === 1 ? "estrela" : "estrelas"}`;
}

function sellValue(cost: number, star: number | undefined): number {
  return cost * (normalizedStar(star) === 3 ? 9 : normalizedStar(star) === 2 ? 3 : 1);
}

function spriteStage(documentRef: Document, defId: string, spriteUrl: string, pins: Map<string, PinnedUnitSprite>, className = ""): HTMLElement {
  const figure = makeElement(documentRef, "span", `unit-figure ${className}`.trim());
  figure.setAttribute("aria-hidden", "true");
  const image = makeElement(documentRef, "img", "unit-sprite") as HTMLImageElement;
  const pin = pins.get(defId);
  image.alt = "";
  image.decoding = "async";
  image.loading = "eager";
  image.dataset.unitId = defId;
  image.style.setProperty("--sprite-scale", String(pin?.scale ?? 1));
  image.style.setProperty("--sprite-offset-x", `${(0.5 - (pin?.ground_anchor.x ?? 0.5)) * 100}%`);
  image.style.setProperty("--sprite-offset-y", `${(1 - (pin?.ground_anchor.y ?? 0.985)) * 100}%`);
  setSafeObjectUrlAttribute(image, "src", spriteUrl, documentRef.baseURI)
    || setSafeUrlAttribute(image, "src", spriteUrl, documentRef.baseURI);
  append(figure, image);
  return figure;
}

function unitVisual(documentRef: Document, defId: string, cost: number, star: number | undefined, names: Map<string, string>, artById: Map<string, string | null | undefined>, resolverArtUrls: ReadonlySet<string>, spriteById: Map<string, string | null>, spritePins: Map<string, PinnedUnitSprite>): HTMLElement {
  const colors = COST_COLORS[cost] ?? COST_COLORS[1]!;
  const name = names.get(defId) ?? defId;
  const initial = name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();
  const spriteUrl = spriteById.get(defId) ?? null;
  const chip = makeElement(documentRef, "div", `unit-chip${spriteUrl ? " has-unit-sprite" : ""}`);
  const figure = spriteUrl ? spriteStage(documentRef, defId, spriteUrl, spritePins) : null;
  const portrait = makeElement(documentRef, "div", `portrait fallback-art ${fallbackArtVariant(defId)}`, initial);
  const artUrl = artById.get(defId);
  if (artUrl) {
    const image = makeElement(documentRef, "img");
    image.alt = "";
    image.loading = "lazy";
    image.dataset.unitId = defId;
    const accepted = resolverArtUrls.has(artUrl)
      ? setSafeObjectUrlAttribute(image, "src", artUrl, documentRef.baseURI)
      : setSafeUrlAttribute(image, "src", artUrl, documentRef.baseURI);
    if (accepted) {
      image.addEventListener("error", () => image.remove(), { once: true });
      portrait.append(image);
    }
  }
  setStyle(portrait, { borderColor: colors.border, boxShadow: `0 0 14px ${colors.glow}`, color: colors.label });
  const nameElement = makeElement(documentRef, "div", "name", name);
  setStyle(nameElement, { color: colors.label });
  const stars = makeElement(documentRef, "span", `unit-star star-${normalizedStar(star)}`, starLabel(star));
  stars.setAttribute("aria-hidden", "true");
  if (figure) {
    figure.querySelector("img")?.addEventListener("error", () => {
      chip.classList.remove("has-unit-sprite");
      figure.remove();
    }, { once: true });
    append(chip, figure);
  }
  append(chip, portrait, stars, nameElement, makeElement(documentRef, "div", "cost", `${cost} ouro`));
  return chip;
}

export function renderArena(root: HTMLElement, human: PlayerSnapshot | undefined, ai: PlayerSnapshot | undefined, bundle: PluginBundle, selectedInstanceId: number | null, phase: string, handlers: BoardHandlers, resolveArt?: (unitId: string) => string | null, allowLegacyArtUrls = true, resolveSprite?: (unitId: string) => string | null, enemyLabel = "Rival"): void {
  const documentRef = root.ownerDocument;
  const existingCombatHost = root.querySelector<HTMLElement>("[data-combat-host]");
  replaceChildrenPreservingFocus(root, () => {
    const names = new Map(bundle.units.map((unit) => [unit.id, unit.name]));
    const resolverArtUrls = new Set<string>();
    const artById = new Map<string, string | null | undefined>();
    const spriteById = new Map<string, string | null>();
    const spritePins = new Map<string, PinnedUnitSprite>();
    for (const unit of bundle.units) {
      const resolvedArt = resolveArt?.(unit.id) ?? null;
      if (resolvedArt) resolverArtUrls.add(resolvedArt);
      artById.set(unit.id, resolvedArt ?? (allowLegacyArtUrls ? unit.art_url : null));
      const sprite = resolveSprite?.(unit.id) ?? null;
      spriteById.set(unit.id, sprite);
      if (unit.sprite) spritePins.set(unit.id, unit.sprite);
    }
    const board = human?.board ?? [], enemyBoard = ai?.board ?? [], bench = human?.bench ?? [];
    const fragment = documentRef.createDocumentFragment();
    const field = makeElement(documentRef, "div", "hex-field");
    field.dataset.gamePhase = phase;
    field.dataset.onboardingAnchor = "place";
    const banner = makeElement(documentRef, "div", `phase-banner${phase === "combat" ? " combat" : ""}`, phase === "combat" ? "Combate" : phase === "match_end" ? "Fim" : "Planejamento");
    banner.setAttribute("aria-live", "polite");
    append(field, banner);
    const stack = makeElement(documentRef, "div", "board-stack");
    append(stack, makeElement(documentRef, "div", "board-label enemy", enemyLabel));
    const enemies = makeElement(documentRef, "div", "board-side enemy");
    for (let y = 1; y >= 0; y--) for (let x = 0; x < 4; x++) {
      const unit = enemyBoard.find((entry) => entry.cell[0] === x && entry.cell[1] === y);
      const cell = makeElement(documentRef, "div", `hex-cell${unit ? " enemy-filled" : ""}`);
      if (unit) {
        cell.dataset.combatUnit = String((ai?.player_id ?? 1) * 0x1000000 + unit.instance_id);
        cell.dataset.unitSide = "rival";
        cell.setAttribute("role", "img");
        cell.setAttribute("aria-label", `Unidade inimiga: ${names.get(unit.def_id) ?? unit.def_id}, ${starDescription(unit.star)}`);
        const stage = makeElement(documentRef, "div", "hex-select enemy-unit-stage");
        stage.setAttribute("aria-hidden", "true");
        append(stage, unitVisual(documentRef, unit.def_id, unit.cost, unit.star, names, artById, resolverArtUrls, spriteById, spritePins));
        append(cell, stage);
      }
      else cell.setAttribute("aria-hidden", "true");
      append(enemies, cell);
    }
    append(stack, enemies, makeElement(documentRef, "div", "board-label player", boardCapacityLabel(board.length, human?.level ?? 1)));
    const player = makeElement(documentRef, "div", "board-side player");
    const selectedBoardUnit = board.some((entry) => entry.instance_id === selectedInstanceId);
    const selectedBenchUnit = bench.some((entry) => entry.instance_id === selectedInstanceId);
    const canPlaceSelected = selectedBoardUnit || (selectedBenchUnit && board.length < (human?.level ?? 1));
    for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) {
      const unit = board.find((entry) => entry.cell[0] === x && entry.cell[1] === y);
      const selected = unit?.instance_id === selectedInstanceId;
      const state = boardDecisionState({ phase, selected: selected ? "board" : selectedBenchUnit ? "bench" : selectedBoardUnit ? "board" : null, boardCount: board.length, level: human?.level ?? 1, occupied: Boolean(unit) });
      const validTarget = state.legalTarget;
      const cell = makeElement(documentRef, "div", `hex-cell${unit ? " filled" : ""}${selected ? " selected" : ""}${validTarget ? " valid-target" : ""}`);
      if (unit) {
        cell.dataset.combatUnit = String((human?.player_id ?? 0) * 0x1000000 + unit.instance_id);
        cell.dataset.unitSide = "friendly";
      }
      cell.dataset.decisionState = validTarget ? "legal-target" : selected ? "selected" : unit ? "occupied" : "idle";
      const select = makeElement(documentRef, "button", "hex-select") as HTMLButtonElement;
      select.type = "button";
      select.dataset.x = String(x); select.dataset.y = String(y);
      if (unit) select.dataset.instanceId = String(unit.instance_id);
      select.setAttribute("data-focus-key", `cell:${x}:${y}`);
      select.setAttribute("aria-label", unit
        ? `${selected ? "Unidade selecionada" : "Selecionar"} ${names.get(unit.def_id) ?? unit.def_id}, ${starDescription(unit.star)}, na casa ${x + 1}, ${y + 1}`
        : validTarget
          ? `Colocar unidade na casa ${x + 1}, ${y + 1}`
          : `Casa ${x + 1}, ${y + 1} vazia`);
      select.setAttribute("aria-pressed", String(selected));
      if (unit) {
        append(select, unitVisual(documentRef, unit.def_id, unit.cost, unit.star, names, artById, resolverArtUrls, spriteById, spritePins));
        const sell = makeElement(documentRef, "button", "unit-action sell-unit icon-only");
        sell.innerHTML = icon("gold");
        sell.type = "button"; sell.dataset.sell = String(unit.instance_id); sell.disabled = phase !== "shop";
        sell.setAttribute("aria-label", `Vender ${names.get(unit.def_id) ?? unit.def_id} por ${sellValue(unit.cost, unit.star)} ouro`);
        sell.setAttribute("data-focus-key", `sell:${unit.instance_id}`);
        const actions = makeElement(documentRef, "div", "unit-actions");
        append(actions, sell);
        append(cell, select, actions);
      } else {
        append(select, makeElement(documentRef, "span", validTarget ? "hex-empty-label" : "hex-socket", validTarget ? "Colocar" : undefined));
        append(cell, select);
      }
      append(player, cell);
    }
    append(stack, player);
    append(field, stack);
    const benchRow = makeElement(documentRef, "div", "bench-row");
    for (let index = 0; index < 9; index++) {
      const unit = bench[index];
      if (!unit) {
        const emptySlot = makeElement(documentRef, "div", "bench-slot empty");
        emptySlot.setAttribute("aria-hidden", "true");
        append(benchRow, emptySlot);
        continue;
      }
      const colors = COST_COLORS[unit.cost] ?? COST_COLORS[1]!;
      const name = names.get(unit.def_id) ?? unit.def_id;
      const entry = makeElement(documentRef, "div", "bench-entry");
      const selected = selectedInstanceId === unit.instance_id;
      const spriteUrl = spriteById.get(unit.def_id) ?? null;
      const button = makeElement(documentRef, "button", `bench-slot tactical-button${selected ? " selected" : ""}${spriteUrl ? " has-unit-sprite" : ""}`);
      button.type = "button"; button.dataset.id = String(unit.instance_id); button.setAttribute("data-focus-key", `bench:${unit.instance_id}`); button.setAttribute("aria-label", `Selecionar ${name}, ${starDescription(unit.star)}`); button.setAttribute("aria-pressed", String(selected)); setStyle(button, { borderColor: colors.border });
      const benchPortrait = makeElement(documentRef, "span", `bench-portrait fallback-art ${fallbackArtVariant(unit.def_id)}`, name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase());
      if (spriteUrl) {
        const figure = spriteStage(documentRef, unit.def_id, spriteUrl, spritePins, "bench-figure");
        figure.querySelector("img")?.addEventListener("error", () => {
          button.classList.remove("has-unit-sprite");
          figure.remove();
        }, { once: true });
        append(button, figure);
      }
      const artUrl = artById.get(unit.def_id);
      if (artUrl) {
        const image = makeElement(documentRef, "img");
        image.alt = "";
        image.loading = "lazy";
        image.dataset.unitId = unit.def_id;
        const accepted = resolverArtUrls.has(artUrl)
          ? setSafeObjectUrlAttribute(image, "src", artUrl, documentRef.baseURI)
          : setSafeUrlAttribute(image, "src", artUrl, documentRef.baseURI);
        if (accepted) {
          image.addEventListener("error", () => image.remove(), { once: true });
          benchPortrait.append(image);
        }
      }
      const benchName = makeElement(documentRef, "span", "bench-name", name);
      const stars = makeElement(documentRef, "span", `unit-star star-${normalizedStar(unit.star)}`, starLabel(unit.star));
      stars.setAttribute("aria-hidden", "true");
      append(button, benchPortrait, stars, benchName);
      const sell = makeElement(documentRef, "button", "unit-action sell-unit icon-only");
      sell.innerHTML = icon("gold");
      sell.type = "button"; sell.dataset.sell = String(unit.instance_id); sell.disabled = phase !== "shop";
      sell.setAttribute("aria-label", `Vender ${name} por ${sellValue(unit.cost, unit.star)} ouro`); sell.setAttribute("data-focus-key", `sell:${unit.instance_id}`);
      append(entry, button, sell); append(benchRow, entry);
    }
    append(benchRow, makeElement(documentRef, "div", "bench-capacity", benchCapacityLabel(bench.length)));
    append(field, benchRow);
    if (phase === "match_end") append(field, makeElement(documentRef, "div", "match-over", "FIM DE PARTIDA"));
    append(fragment, field, existingCombatHost ?? makeElement(documentRef, "section", "combat-scene-host"));
    const combatHost = (existingCombatHost ?? fragment.lastElementChild) as HTMLElement | null;
    combatHost?.setAttribute("data-combat-host", "true");
    return fragment;
  });
  root.querySelectorAll<HTMLButtonElement>(".board-side.player .hex-select").forEach((button) => {
    button.addEventListener("click", () => {
      const instanceId = button.dataset.instanceId;
      if (instanceId != null) handlers.onSelectBench(Number(instanceId));
      else handlers.onSelectCell(Number(button.dataset.x), Number(button.dataset.y));
    });
  });
  root.querySelectorAll<HTMLButtonElement>(".bench-slot[data-id]").forEach((button) => {
    button.addEventListener("click", () => {
      const instanceId = Number(button.dataset.id);
      handlers.onSelectBench(instanceId);
      queueMicrotask(() => {
        const button = root.querySelector<HTMLButtonElement>(`.bench-slot[data-id="${instanceId}"]`);
        if (button) button.focus({ preventScroll: true });
      });
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-sell]").forEach((button) => {
    const sell = () => {
      if (handlers.onSell) handlers.onSell(Number(button.dataset.sell));
      else button.dispatchEvent(new Event("tft-sell", { bubbles: true }));
    };
    button.addEventListener("click", () => sell());
    button.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (isActivationKey(event.key)) { event.preventDefault(); sell(); }
    });
  });
}
