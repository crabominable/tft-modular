import type { CombatEvent } from "../types.ts";
import { append, makeElement } from "./dom.ts";
import type { CombatPresenterScene } from "./combat-events.ts";
import { combatResultWinner, feedbackForCombatEvent } from "./combat-events.ts";
import { MotionController } from "./motion.ts";
import { MOTION_DURATIONS } from "./motion-language.ts";
import type { MatchSnapshot } from "../types.ts";
import { icon } from "../app/icons.ts";

export type CombatSceneOptions = {
  document?: Document;
  resolveUnitLabel?: (id: number) => string;
  onPause?: () => void;
  onResume?: () => void;
  onSpeed?: (speed: number) => void;
  onSkipToResult?: () => void;
  maxLogEntries?: number;
};

type UnitView = {
  card: HTMLElement;
  hp: HTMLElement;
  shield: HTMLElement;
  action: HTMLElement;
};

const speeds = [0.5, 1, 2, 4] as const;
const EFFECT_CLASSES: Record<string, string> = {
  DAMAGE: "combat-damage",
  HEAL: "combat-heal",
  SHIELD: "combat-shield",
  STUN: "combat-stun",
  STAT_MOD: "combat-stat-mod",
};

let combatReviewSequence = 0;

export function combatEffectClass(effectType: string): string {
  return EFFECT_CLASSES[effectType] ?? "combat-unknown";
}

/** DOM-only combat surface. The presenter supplies immutable event snapshots. */
export class CombatScene implements CombatPresenterScene {
  private readonly root: HTMLElement;
  private readonly documentRef: Document;
  private readonly resolveUnitLabel: (id: number) => string;
  private readonly onPause?: () => void;
  private readonly onResume?: () => void;
  private readonly onSpeed?: (speed: number) => void;
  private readonly onSkipToResult?: () => void;
  private readonly maxLogEntries: number;
  private readonly units: HTMLElement;
  private readonly log: HTMLOListElement;
  private readonly details: HTMLDivElement;
  private readonly reviewToggle: HTMLButtonElement;
  private readonly reviewLabel: HTMLSpanElement;
  private readonly status: HTMLElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly speedSelect: HTMLSelectElement;
  private readonly unitViews = new Map<number, UnitView>();
  private readonly motion = new MotionController();
  private readonly activeFocus = new Set<UnitView>();
  private reducedMotion = false;

  constructor(root: HTMLElement, options: CombatSceneOptions = {}) {
    this.root = root;
    this.documentRef = options.document ?? root.ownerDocument;
    this.resolveUnitLabel = options.resolveUnitLabel ?? ((id) => `Unidade #${id}`);
    this.onPause = options.onPause;
    this.onResume = options.onResume;
    this.onSpeed = options.onSpeed;
    this.onSkipToResult = options.onSkipToResult;
    this.maxLogEntries = Math.max(20, options.maxLogEntries ?? 60);
    this.root.classList.add("combat-scene", "tactical-panel");
    this.root.setAttribute("aria-label", "Apresentação do combate");

    const summary = makeElement(this.documentRef, "div", "combat-summary");
    const heading = makeElement(this.documentRef, "h3", "panel-title", "Combate");
    const details = makeElement(this.documentRef, "div", "combat-details");
    details.id = `combat-review-details-${++combatReviewSequence}`;
    this.details = details;
    const reviewToggle = makeElement(this.documentRef, "button", "btn-tft tactical-button combat-review-toggle") as HTMLButtonElement;
    this.reviewToggle = reviewToggle;
    reviewToggle.type = "button";
    reviewToggle.hidden = true;
    reviewToggle.setAttribute("aria-controls", details.id);
    reviewToggle.setAttribute("aria-expanded", "true");
    const reviewIcon = makeElement(this.documentRef, "span", "combat-review-icon");
    reviewIcon.innerHTML = icon("replay");
    this.reviewLabel = makeElement(this.documentRef, "span", "combat-review-label", "Ver detalhes");
    append(reviewToggle, reviewIcon, this.reviewLabel);
    reviewToggle.addEventListener("click", () => {
      this.setReviewCollapsed(this.root.dataset.collapsed !== "true");
    });

    const controls = makeElement(this.documentRef, "div", "combat-controls");
    this.pauseButton = makeElement(this.documentRef, "button", "btn-tft tactical-button combat-pause", "Pausar") as HTMLButtonElement;
    this.pauseButton.type = "button";
    this.pauseButton.setAttribute("aria-label", "Pausar apresentação do combate");
    this.pauseButton.addEventListener("click", () => {
      if (this.pauseButton.getAttribute("aria-pressed") === "true") this.onResume?.();
      else this.onPause?.();
    });
    const speedLabel = makeElement(this.documentRef, "label", "combat-speed-label", "Velocidade");
    this.speedSelect = this.documentRef.createElement("select");
    this.speedSelect.className = "combat-speed tactical-button";
    this.speedSelect.setAttribute("aria-label", "Velocidade da apresentação");
    for (const speed of speeds) {
      const option = this.documentRef.createElement("option");
      option.value = String(speed);
      option.textContent = `${speed}×`;
      this.speedSelect.append(option);
    }
    this.speedSelect.addEventListener("change", () => this.onSpeed?.(Number(this.speedSelect.value)));
    speedLabel.append(this.speedSelect);
    const skip = makeElement(this.documentRef, "button", "btn-tft tactical-button combat-skip", "Pular para resultado") as HTMLButtonElement;
    skip.type = "button";
    skip.addEventListener("click", () => this.onSkipToResult?.());
    append(controls, this.pauseButton, speedLabel, skip);

    this.status = makeElement(this.documentRef, "p", "combat-status", "Aguardando eventos de combate.");
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    this.status.setAttribute("aria-atomic", "true");
    this.units = makeElement(this.documentRef, "div", "combat-units");
    this.units.setAttribute("aria-label", "Estado das unidades");
    this.log = this.documentRef.createElement("ol");
    this.log.className = "combat-log";
    this.log.dataset.scrollPreserve = "combat-log";
    this.log.setAttribute("aria-label", "Registro de combate");
    append(summary, heading, this.status, controls, reviewToggle);
    append(details, this.units, this.log);
    append(this.root, summary, details);
    this.setReviewCollapsed(true);
  }

  reset(): void {
    this.motion.dispose();
    this.activeFocus.clear();
    this.units.replaceChildren();
    this.log.replaceChildren();
    this.unitViews.clear();
    delete this.root.dataset.activeEffect;
    delete this.root.dataset.resultReady;
    this.reviewToggle.hidden = true;
    this.setReviewCollapsed(true);
    this.setPaused(false);
    this.status.textContent = "Aguardando eventos de combate.";
  }

  renderPreCombat(snapshot: MatchSnapshot): void {
    delete this.root.dataset.resultReady;
    this.reviewToggle.hidden = false;
    this.setReviewCollapsed(true);
    for (const player of snapshot.players) {
      for (const unit of player.board) {
        const combatId = player.player_id === 0 ? unit.instance_id : player.player_id * 0x1000000 + unit.instance_id;
        this.ensureUnit(combatId);
      }
    }
    this.status.textContent = "Estado pré-combate carregado. Aguardando a resolução.";
  }

  renderFinalSnapshot(snapshot: MatchSnapshot): void {
    this.status.textContent = combatResultWinner(snapshot) === null ? "Combate concluído: empate." : "Combate concluído. Resultado disponível.";
    this.root.dataset.resultReady = "true";
    this.reviewToggle.hidden = false;
    this.setReviewCollapsed(true);
  }

  renderEvent(event: CombatEvent): void {
    const source = this.ensureUnit(event.source);
    const target = this.ensureUnit(event.target);
    source.action.textContent = `Ação: ${this.actionLabel(event)}`;
    target.hp.textContent = `HP ${event.remaining_hp}`;
    target.shield.textContent = `Escudo ${event.remaining_shield}`;
    target.action.textContent = `Alvo: ${this.resolveUnitLabel(event.source)}`;
    target.card.dataset.dead = String(event.remaining_hp <= 0);
    target.card.setAttribute("aria-label", `${this.resolveUnitLabel(event.target)}${event.remaining_hp <= 0 ? ", derrotada" : ""}`);
    const feedback = feedbackForCombatEvent(event);
    const effectClass = combatEffectClass(event.effect_type);
    this.focus(source, "combat-cast", MOTION_DURATIONS.phase);
    this.focus(target, feedback.kind === "death" ? "combat-death" : effectClass, MOTION_DURATIONS.feedback);
    target.card.dataset.effect = event.effect_type;
    if (event.effect_type === "DAMAGE" || event.effect_type === "HEAL" || event.effect_type === "SHIELD") {
      const amount = makeElement(this.documentRef, "span", `combat-float-number ${effectClass}`, `${event.effect_type === "DAMAGE" ? "−" : "+"}${Math.abs(event.amount)}`);
      amount.setAttribute("aria-hidden", "true"); (this.boardActor(target) ?? target.card).append(amount);
      const schedule = this.documentRef.defaultView?.setTimeout.bind(this.documentRef.defaultView) ?? setTimeout;
      schedule(() => amount.remove(), this.reducedMotion ? 1 : 760);
    }

    const item = this.documentRef.createElement("li");
    item.className = `combat-log-entry ${combatEffectClass(event.effect_type)}`;
    item.dataset.sequence = String(event.sequence);
    const readable = readableCombatEvent(event, this.resolveUnitLabel);
    item.textContent = readable;
    item.setAttribute("aria-label", readable);
    this.log.append(item);
    while (this.log.children.length > this.maxLogEntries) this.log.firstElementChild?.remove();
    this.status.textContent = `Tick ${event.tick}: ${readable}`;
    this.root.dataset.activeEffect = event.effect_type;
  }

  renderDiagnostic(message: string): void {
    const item = this.documentRef.createElement("li");
    item.className = "combat-log-entry combat-diagnostic";
    item.textContent = `Diagnóstico: ${message}`;
    this.log.append(item);
    while (this.log.children.length > this.maxLogEntries) this.log.firstElementChild?.remove();
  }

  setPaused(paused: boolean): void {
    this.pauseButton.textContent = paused ? "Retomar" : "Pausar";
    this.pauseButton.setAttribute("aria-pressed", String(paused));
    this.pauseButton.setAttribute("aria-label", paused ? "Retomar apresentação do combate" : "Pausar apresentação do combate");
    this.root.dataset.paused = String(paused);
  }

  setSpeed(speed: number): void {
    this.speedSelect.value = String(speed);
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    this.motion.setReducedMotion(reduced);
    if (reduced) this.clearFocus();
    this.root.classList.toggle("reduced-motion", reduced);
  }

  private setReviewCollapsed(collapsed: boolean): void {
    this.root.dataset.collapsed = String(collapsed);
    this.details.hidden = collapsed;
    this.reviewToggle.setAttribute("aria-expanded", String(!collapsed));
    this.reviewLabel.textContent = collapsed ? "Ver detalhes" : "Ocultar detalhes";
  }

  private focus(view: UnitView, className: string, duration: number): void {
    if (this.reducedMotion) return;
    if (!this.activeFocus.has(view) && this.activeFocus.size >= 2) {
      const oldest = this.activeFocus.values().next().value as UnitView | undefined;
      if (oldest) this.releaseFocus(oldest);
    }
    this.activeFocus.add(view);
    const id = view.card.dataset.combatUnit ?? "";
    this.motion.play("combat:" + id + ":" + className, view.card, className, duration);
    const actor = this.boardActor(view);
    if (actor) this.motion.play("combat-piece:" + id + ":" + className, actor, className, duration);
  }

  private releaseFocus(view: UnitView): void {
    for (const className of ["combat-cast", "combat-damage", "combat-heal", "combat-shield", "combat-stun", "combat-stat-mod", "combat-death"]) {
      view.card.classList.remove(className);
      const id = view.card.dataset.combatUnit ?? "";
      this.motion.cancel("combat:" + id + ":" + className);
      const actor = this.boardActor(view);
      actor?.classList.remove(className);
      this.motion.cancel("combat-piece:" + id + ":" + className);
    }
    this.activeFocus.delete(view);
  }

  private clearFocus(): void {
    for (const view of [...this.activeFocus]) this.releaseFocus(view);
  }

  private boardActor(view: UnitView): HTMLElement | null {
    const id = view.card.dataset.combatUnit;
    if (!id) return null;
    return this.root.parentElement?.querySelector<HTMLElement>('.hex-cell[data-combat-unit="' + id + '"] .unit-chip') ?? null;
  }

  private ensureUnit(id: number): UnitView {
    const existing = this.unitViews.get(id);
    if (existing) return existing;
    const card = makeElement(this.documentRef, "article", "combat-unit-card tactical-card");
    card.dataset.combatUnit = String(id);
    const identity = makeElement(this.documentRef, "strong", "combat-unit-identity", this.resolveUnitLabel(id));
    const hp = makeElement(this.documentRef, "span", "combat-unit-hp", "HP —");
    const shield = makeElement(this.documentRef, "span", "combat-unit-shield", "Escudo —");
    const action = makeElement(this.documentRef, "span", "combat-unit-action", "Ação —");
    append(card, identity, hp, shield, action);
    this.units.append(card);
    const view = { card, hp, shield, action };
    this.unitViews.set(id, view);
    return view;
  }

  private actionLabel(event: CombatEvent): string {
    if (event.effect_type === "DAMAGE") return `Ataque em ${this.resolveUnitLabel(event.target)}`;
    if (event.effect_type === "HEAL") return `Cura em ${this.resolveUnitLabel(event.target)}`;
    if (event.effect_type === "SHIELD") return `Escudo em ${this.resolveUnitLabel(event.target)}`;
    if (event.effect_type === "STUN") return `Atordoamento em ${this.resolveUnitLabel(event.target)}`;
    if (event.effect_type === "STAT_MOD") return `Modificador em ${this.resolveUnitLabel(event.target)}`;
    return `Efeito ${event.effect_type} em ${this.resolveUnitLabel(event.target)}`;
  }
}

function readableCombatEvent(event: CombatEvent, resolveUnitLabel: (id: number) => string): string {
  const source = resolveUnitLabel(event.source);
  const target = resolveUnitLabel(event.target);
  if (event.effect_type === "DAMAGE") return `${source} ataca ${target}: ${Math.abs(event.amount)} de dano · HP ${event.remaining_hp} · escudo ${event.remaining_shield}`;
  if (event.effect_type === "HEAL") return `${source} cura ${target}: +${Math.abs(event.amount)} HP · HP ${event.remaining_hp}`;
  if (event.effect_type === "SHIELD") return `${source} protege ${target}: +${Math.abs(event.amount)} escudo · escudo ${event.remaining_shield}`;
  const amount = event.amount === 0 ? "" : ` (${event.amount > 0 ? "+" : ""}${event.amount})`;
  if (event.effect_type === "STUN") return `${source} atordoa ${target}${amount}`;
  if (event.effect_type === "STAT_MOD") return `${source} modifica ${target}${amount}`;
  return `${source} usa ${event.effect_type} em ${target}${amount}`;
}
