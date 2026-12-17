import type { CombatEvent, MatchSnapshot } from "../types.ts";
import { CombatScene } from "./combat-scene.ts";
import { CombatTimeline, type CombatScheduler } from "./combat-timeline.ts";

const KNOWN_EFFECTS = new Set(["DAMAGE", "HEAL", "SHIELD", "STUN", "STAT_MOD"]);

export type CombatPresentation = {
  preCombatSnapshot: MatchSnapshot;
  events: CombatEvent[];
  finalSnapshot: MatchSnapshot;
};

/** Resolve the outcome of the combat being presented, including snapshots
 * that already advanced into the next shop phase. */
export function combatResultWinner(snapshot: MatchSnapshot): number | null | undefined {
  if (snapshot.phase === "match_end") return snapshot.winner_player;
  return snapshot.last_combat_result?.winner_player;
}

export type PresentationFeedbackKind = "purchase" | "place" | "sell" | "damage" | "heal" | "shield" | "stun" | "death" | "result" | "stat-mod" | "unknown";
export type PresentationFeedback = {
  kind: PresentationFeedbackKind;
  affectedInstanceIds: number[];
};
export type EnginePresentationEvent = { type: string; instance_id?: number; source?: number; target?: number } & Record<string, unknown>;

export function feedbackForCombatEvent(event: CombatEvent): PresentationFeedback {
  const affectedInstanceIds = [...new Set([event.source, event.target])];
  if (event.effect_type === "DAMAGE") return { kind: event.remaining_hp <= 0 ? "death" : "damage", affectedInstanceIds };
  if (event.effect_type === "HEAL") return { kind: "heal", affectedInstanceIds };
  if (event.effect_type === "SHIELD") return { kind: "shield", affectedInstanceIds };
  if (event.effect_type === "STUN") return { kind: "stun", affectedInstanceIds };
  if (event.effect_type === "STAT_MOD") return { kind: "stat-mod", affectedInstanceIds };
  return { kind: "unknown", affectedInstanceIds };
}

export function feedbackForEngineEvent(event: EnginePresentationEvent): PresentationFeedback {
  const affectedInstanceIds = typeof event.instance_id === "number" ? [event.instance_id] : [];
  if (event.type === "unit_bought") return { kind: "purchase", affectedInstanceIds };
  if (event.type === "unit_placed") return { kind: "place", affectedInstanceIds };
  if (event.type === "unit_sold") return { kind: "sell", affectedInstanceIds };
  if (event.type === "match_ended") return { kind: "result", affectedInstanceIds };
  return { kind: "unknown", affectedInstanceIds };
}

export type CombatDiagnostic = {
  code: "unknown-event";
  effectType: string;
  sequence: number;
  message: string;
};

export type CombatPresenterScene = {
  reset: () => void;
  renderPreCombat: (snapshot: MatchSnapshot) => void;
  renderFinalSnapshot: (snapshot: MatchSnapshot) => void;
  renderEvent: (event: CombatEvent) => void;
  renderDiagnostic: (message: string) => void;
  setPaused: (paused: boolean) => void;
  setSpeed: (speed: number) => void;
  setReducedMotion: (reduced: boolean) => void;
};

export type CombatPresenter = {
  start(presentation: CombatEvent[] | CombatPresentation, options: { reducedMotion: boolean; speed: number }): void;
  pause(): void;
  resume(): void;
  setSpeed(speed: 0.5 | 1 | 2 | 4): void;
  setReducedMotion(reduced: boolean): void;
  dispose(): void;
};

export type CombatPresenterOptions = {
  scheduler?: CombatScheduler;
  scene?: CombatPresenterScene;
  onCombatTick?: (tick: number) => void;
  onDiagnostic?: (diagnostic: CombatDiagnostic) => void;
  onSpeed?: (speed: 0.5 | 1 | 2 | 4) => void;
  onComplete?: (presentation: CombatPresentation | null) => void;
  resolveUnitLabel?: (id: number) => string;
};

/** Stable, allocation-light fingerprint for the complete observable event stream. */
export function combatEventsFingerprint(events: CombatEvent[]): string {
  let hash = 0x811c9dc5;
  const update = (value: string): void => {
    const encoded = `${value.length}:${value}`;
    for (let index = 0; index < encoded.length; index += 1) {
      hash ^= encoded.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  };

  update(String(events.length));
  for (const event of events) {
    update(String(event.sequence));
    update(String(event.tick));
    update(String(event.source));
    update(String(event.target));
    update(event.effect_type);
    update(String(event.amount));
    update(String(event.remaining_hp));
    update(String(event.remaining_shield));
  }
  return hash.toString(16).padStart(8, "0");
}

export function sortCombatEvents(events: CombatEvent[]): CombatEvent[] {
  return events
    .map((event) => ({ ...event }))
    .sort((left, right) => left.sequence - right.sequence || left.tick - right.tick);
}

export function diagnoseCombatEvents(events: CombatEvent[]): CombatDiagnostic[] {
  return events
    .filter((event) => !KNOWN_EFFECTS.has(event.effect_type))
    .map((event) => ({
      code: "unknown-event" as const,
      effectType: event.effect_type,
      sequence: event.sequence,
      message: `Evento de combate desconhecido “${event.effect_type}” na sequência ${event.sequence}.`,
    }));
}

export function describeCombatEvent(event: CombatEvent, resolveUnitLabel: (id: number) => string = (id) => `Unidade #${id}`): string {
  const source = resolveUnitLabel(event.source);
  const target = resolveUnitLabel(event.target);
  const amount = event.amount === 0 ? "" : ` (${event.amount > 0 ? "+" : ""}${event.amount})`;
  if (event.effect_type === "DAMAGE") return `${source} ataca ${target}: ${Math.abs(event.amount)} de dano · HP ${event.remaining_hp} · escudo ${event.remaining_shield}`;
  if (event.effect_type === "HEAL") return `${source} cura ${target}: +${Math.abs(event.amount)} HP · HP ${event.remaining_hp}`;
  if (event.effect_type === "SHIELD") return `${source} protege ${target}: +${Math.abs(event.amount)} escudo · escudo ${event.remaining_shield}`;
  if (event.effect_type === "STUN") return `${source} atordoa ${target}${amount}`;
  if (event.effect_type === "STAT_MOD") return `${source} modifica ${target}${amount}`;
  return `${source} usa ${event.effect_type} em ${target}${amount}`;
}

class NullScene implements CombatPresenterScene {
  reset() {}
  renderPreCombat(_snapshot: MatchSnapshot) {}
  renderFinalSnapshot(_snapshot: MatchSnapshot) {}
  renderEvent(_event: CombatEvent) {}
  renderDiagnostic(_message: string) {}
  setPaused(_paused: boolean) {}
  setSpeed(_speed: number) {}
  setReducedMotion(_reduced: boolean) {}
}

export function createCombatPresenter(root: HTMLElement | null, options: CombatPresenterOptions = {}): CombatPresenter & { skipToResult(): void } {
  let presenter: (CombatPresenter & { skipToResult(): void }) | null = null;
  let timeline: CombatTimeline;
  let activePresentation: CombatPresentation | null = null;
  const scene = options.scene ?? (root
    ? new CombatScene(root, {
      resolveUnitLabel: options.resolveUnitLabel,
      onPause: () => presenter?.pause(),
      onResume: () => presenter?.resume(),
      onSpeed: (speed) => {
        if (speed === 0.5 || speed === 1 || speed === 2 || speed === 4) {
          options.onSpeed?.(speed);
          presenter?.setSpeed(speed);
        }
      },
      onSkipToResult: () => presenter?.skipToResult(),
    })
    : new NullScene());

  timeline = new CombatTimeline({
    scheduler: options.scheduler,
    onEvent: (event) => {
      options.onCombatTick?.(event.tick);
      scene.renderEvent(event);
    },
    onComplete: () => {
      scene.setPaused(false);
      if (activePresentation) scene.renderFinalSnapshot(activePresentation.finalSnapshot);
      options.onComplete?.(activePresentation);
    },
  });
  presenter = {
    start(input, startOptions) {
      const speed = startOptions.speed === 0.5 || startOptions.speed === 1 || startOptions.speed === 2 || startOptions.speed === 4
        ? startOptions.speed
        : 1;
      const events = Array.isArray(input) ? input : input.events;
      activePresentation = Array.isArray(input) ? null : input;
      const ordered = sortCombatEvents(events);
      scene.reset();
      if (activePresentation) scene.renderPreCombat(activePresentation.preCombatSnapshot);
      scene.setPaused(false);
      scene.setReducedMotion(startOptions.reducedMotion);
      scene.setSpeed(speed);
      for (const diagnostic of diagnoseCombatEvents(ordered)) {
        scene.renderDiagnostic(diagnostic.message);
        options.onDiagnostic?.(diagnostic);
        console.warn(`[combat-presenter] ${diagnostic.message}`);
      }
      timeline.start(ordered, { reducedMotion: startOptions.reducedMotion, speed });
    },
    pause() {
      timeline.pause();
      scene.setPaused(true);
    },
    resume() {
      timeline.resume();
      scene.setPaused(false);
    },
    setSpeed(speed) {
      timeline.setSpeed(speed);
      scene.setSpeed(speed);
    },
    setReducedMotion(reduced) {
      scene.setReducedMotion(reduced);
      timeline.setReducedMotion(reduced);
    },
    skipToResult() {
      timeline.skipToEnd();
    },
    dispose() {
      timeline.dispose();
      scene.setPaused(false);
    },
  };
  return presenter;
}

export type { CombatScheduler } from "./combat-timeline.ts";
