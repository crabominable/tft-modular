import type { PlayerSnapshot, PluginBundle } from "../types.ts";
import { COST_COLORS } from "../types.ts";
import { append, makeElement, replaceChildrenPreservingFocus, setSafeObjectUrlAttribute, setSafeUrlAttribute, setStyle } from "./dom.ts";
import { fallbackArtVariant } from "./visual.ts";
import { icon, type IconName } from "../app/icons.ts";
import type { PinnedUnitSprite } from "./assets.ts";

export type ShopHandlers = { onBuy: (shopIndex: number) => void; onReroll: () => void; onBuyXp: () => void; onEndShop: () => void; onAutoPlace: () => void };

export function shopDecisionState(input: { phase: string; shopOpen: boolean; shopReady: boolean; presentationActive: boolean; commandPending: boolean; benchCount: number; boardCount: number }): { state: "buy" | "place" | "ready" | "waiting" | "combat" | "result"; message: string; primaryAction: string } {
  if (input.commandPending) return { state: "waiting", message: "Aguardando a confirmação do servidor.", primaryAction: "Aguardando servidor" };
  if (input.phase === "match_end") return { state: "result", message: "Resultado disponível. Revise a partida.", primaryAction: "Ver resultado" };
  if (input.phase === "combat" || input.presentationActive) return { state: "combat", message: "Combate em andamento. Acompanhe a batalha.", primaryAction: "Acompanhar combate" };
  if (input.phase === "shop" && input.shopReady) return { state: "waiting", message: "Você confirmou. Aguardando o rival.", primaryAction: "Aguardando rival" };
  if (!input.shopOpen) return { state: "combat", message: "A loja está fechada. Acompanhe o combate e prepare a próxima rodada.", primaryAction: "Acompanhar combate" };
  if (input.boardCount > 0 && input.benchCount === 0) return { state: "ready", message: "Seu campo está pronto. Confirme quando estiver preparado.", primaryAction: "Confirmar rodada" };
  if (input.benchCount === 0) return { state: "buy", message: "Compre uma unidade para começar a montar seu campo.", primaryAction: "Comprar unidade" };
  return { state: "place", message: "Posicione uma unidade ou confirme quando estiver pronto.", primaryAction: "Posicionar unidade" };
}

export function xpProgress(level: number, xp: number): number {
  const thresholds = [0, 0, 2, 6, 10, 20, 36, 56, 80, 100];
  if (level >= 9) return 100;
  const current = thresholds[Math.max(1, level)] ?? 0;
  const next = thresholds[Math.min(9, level + 1)] ?? current;
  return Math.min(100, Math.max(0, Math.round(((xp - current) / Math.max(1, next - current)) * 100)));
}

function actionButton(documentRef: Document, className: string, action: string, label: string, disabled: boolean, iconName?: IconName, accessibleLabel = label): HTMLButtonElement {
  const button = makeElement(documentRef, "button", className);
  button.type = "button";
  button.dataset.act = action;
  button.disabled = disabled;
  button.setAttribute("aria-label", accessibleLabel);
  button.setAttribute("data-focus-key", `action:${action}`);
  if (iconName) {
    const glyph = makeElement(documentRef, "span", "button-icon");
    glyph.innerHTML = icon(iconName);
    append(button, glyph);
  }
  append(button, makeElement(documentRef, "span", "button-label", label));
  return button;
}

export function renderShopDock(root: HTMLElement, human: PlayerSnapshot | undefined, bundle: PluginBundle, shopOpen: boolean, handlers: ShopHandlers, resolveArt?: (unitId: string) => string | null, allowLegacyArtUrls = true, resolveSprite?: (unitId: string) => string | null, phase = "combat", presentationActive = false, commandPending = false): void {
  const documentRef = root.ownerDocument;
  root.dataset.shopOpen = String(shopOpen);
  replaceChildrenPreservingFocus(root, () => {
    const names = new Map(bundle.units.map((unit) => [unit.id, unit.name]));
    const traitNames = new Map(bundle.traits.map((trait) => [trait.id, trait.name]));
    const slots = human?.shop ?? [], level = human?.level ?? 1, xp = human?.xp ?? 0, gold = human?.gold ?? 0;
    const fragment = documentRef.createDocumentFragment();
    root.dataset.gamePhase = phase;
    root.dataset.shopReady = String(human?.shop_ready ?? false);
    root.dataset.commandPending = String(commandPending);
    const decision = shopDecisionState({ phase, shopOpen, shopReady: human?.shop_ready ?? false, presentationActive, commandPending, benchCount: human?.bench.length ?? 0, boardCount: human?.board.length ?? 0 });
    root.dataset.shopDecision = decision.state;
    const guidance = makeElement(documentRef, "p", "shop-guidance", decision.message);
    guidance.dataset.onboardingAnchor = decision.state === "buy" ? "buy" : "end-shop";
    guidance.dataset.shopDecision = decision.state;
    guidance.setAttribute("role", "status");
    guidance.setAttribute("aria-live", "polite");
    append(fragment, guidance);
    const controls = makeElement(documentRef, "div", "shop-controls");
    append(controls, makeElement(documentRef, "div", "lvl-block", `Nível ${level} · XP ${xp}`));
    const track = makeElement(documentRef, "div", "xp-track");
    const fill = makeElement(documentRef, "i");
    setStyle(fill, { width: `${xpProgress(level, xp)}%` });
    append(track, fill);
    append(controls, track, actionButton(documentRef, "btn-tft", "buyxp", "XP · 4", !(shopOpen && gold >= 4), "spark", "Comprar XP por 4 de ouro"), actionButton(documentRef, "btn-tft gold-btn", "reroll", "Rolar · 2", !(shopOpen && gold >= 2), "replay", "Renovar a loja por 2 de ouro"));
    append(fragment, controls);

    const row = makeElement(documentRef, "div", "shop-row");
    row.dataset.scrollPreserve = "shop-row";
    for (let index = 0; index < 5; index++) {
      const offer = slots[index];
      if (!offer) {
        const card = makeElement(documentRef, "div", "shop-card empty tactical-card");
        card.setAttribute("aria-hidden", "true");
        append(card, makeElement(documentRef, "div", "art fallback-art art-empty"));
        append(row, card);
        continue;
      }
      const unit = bundle.units.find((entry) => entry.id === offer.def_id);
      const colors = COST_COLORS[offer.cost] ?? COST_COLORS[1]!;
      const name = names.get(offer.def_id) ?? offer.def_id;
      const traits = (unit?.traits ?? []).map((trait) => traitNames.get(trait) ?? trait).join(" · ");
      const initial = name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();
      const card = makeElement(documentRef, "div", "shop-card tactical-card");
      setStyle(card, { borderColor: colors.border, boxShadow: `0 0 18px ${colors.glow}` });
      const spriteUrl = resolveSprite?.(offer.def_id) ?? null;
      if (spriteUrl && unit?.sprite) {
        card.classList.add("has-unit-sprite");
        const figure = makeElement(documentRef, "span", "unit-figure shop-unit-figure");
        figure.setAttribute("aria-hidden", "true");
        const sprite = makeElement(documentRef, "img", "unit-sprite") as HTMLImageElement;
        sprite.alt = "";
        sprite.decoding = "async";
        sprite.loading = "eager";
        sprite.dataset.unitId = offer.def_id;
        sprite.style.setProperty("--sprite-scale", String(unit.sprite.scale));
        sprite.style.setProperty("--sprite-offset-x", `${(0.5 - unit.sprite.ground_anchor.x) * 100}%`);
        sprite.style.setProperty("--sprite-offset-y", `${(1 - unit.sprite.ground_anchor.y) * 100}%`);
        const accepted = setSafeObjectUrlAttribute(sprite, "src", spriteUrl, documentRef.baseURI)
          || setSafeUrlAttribute(sprite, "src", spriteUrl, documentRef.baseURI);
        if (accepted) {
          sprite.addEventListener("error", () => {
            card.classList.remove("has-unit-sprite");
            figure.remove();
          }, { once: true });
          append(figure, sprite);
          append(card, figure);
        } else {
          card.classList.remove("has-unit-sprite");
        }
      }
      const cost = makeElement(documentRef, "span", "cost-tag", offer.cost);
      setStyle(cost, { color: colors.label, borderColor: colors.border });
      const art = makeElement(documentRef, "div", `art fallback-art ${fallbackArtVariant(offer.def_id)}`, initial);
      const resolvedArtUrl = resolveArt?.(offer.def_id) ?? null;
      const artUrl = resolvedArtUrl ?? (allowLegacyArtUrls ? unit?.art_url : null);
      if (artUrl) {
        const image = makeElement(documentRef, "img");
        image.alt = "";
        image.loading = "lazy";
        image.dataset.unitId = offer.def_id;
        const accepted = resolvedArtUrl
          ? setSafeObjectUrlAttribute(image, "src", resolvedArtUrl, documentRef.baseURI)
          : setSafeUrlAttribute(image, "src", artUrl, documentRef.baseURI);
        if (accepted) {
          image.addEventListener("error", () => image.remove(), { once: true });
          art.append(image);
        }
      }
      setStyle(art, { color: colors.label, borderColor: colors.border, boxShadow: `inset 0 0 24px ${colors.glow}` });
      const title = makeElement(documentRef, "div", "title", name);
      setStyle(title, { color: colors.label });
      append(card, cost, art, title, makeElement(documentRef, "div", "traits-line", traits || "—"));
      const buy = makeElement(documentRef, "button", "buy tactical-button");
      const buyIcon = makeElement(documentRef, "span", "button-icon");
      buyIcon.innerHTML = icon("gold");
      append(buy, buyIcon, makeElement(documentRef, "span", "button-label", `Recrutar · ${offer.cost}`));
      buy.type = "button";
      buy.dataset.buy = String(index);
      buy.dataset.onboardingAnchor = "buy";
      buy.disabled = !(shopOpen && gold >= offer.cost);
      buy.setAttribute("aria-label", `Comprar ${name} por ${offer.cost} ouro`);
      buy.setAttribute("data-focus-key", `shop-buy:${index}`);
      append(card, buy);
      append(row, card);
    }
    append(fragment, row);
    const end = makeElement(documentRef, "div", "shop-end");
    const endShop = actionButton(documentRef, "btn-tft ready", "endshop", "Pronto", !shopOpen, "check");
    endShop.dataset.onboardingAnchor = "end-shop";
    append(end, actionButton(documentRef, "btn-tft", "autoplace", "Auto", !shopOpen, "spark", "Formação automática"), endShop);
    append(fragment, end);
    return fragment;
  });

  root.querySelectorAll<HTMLButtonElement>("[data-buy]").forEach((button) => button.addEventListener("click", () => handlers.onBuy(Number(button.dataset.buy))));
  root.querySelector<HTMLButtonElement>('[data-act="reroll"]')?.addEventListener("click", handlers.onReroll);
  root.querySelector<HTMLButtonElement>('[data-act="buyxp"]')?.addEventListener("click", handlers.onBuyXp);
  root.querySelector<HTMLButtonElement>('[data-act="endshop"]')?.addEventListener("click", handlers.onEndShop);
  root.querySelector<HTMLButtonElement>('[data-act="autoplace"]')?.addEventListener("click", handlers.onAutoPlace);
}
