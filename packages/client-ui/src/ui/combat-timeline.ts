import type { CombatEvent } from "../types.ts";

export const COMBAT_EVENT_DELAY_MS = 120;

export type CombatScheduler = {
  now?: () => number;
  setTimeout: (callback: () => void, delay: number) => number;
  clearTimeout: (id: number) => void;
  requestAnimationFrame: (callback: () => void) => number;
  cancelAnimationFrame: (id: number) => void;
};

export type CombatTimelineOptions = {
  scheduler?: CombatScheduler;
  onEvent: (event: CombatEvent) => void;
  onComplete?: () => void;
};

function defaultScheduler(): CombatScheduler {
  const globalRef = globalThis as typeof globalThis & {
    requestAnimationFrame?: (callback: FrameRequestCallback) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  return {
    now: () => Date.now(),
    setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay) as unknown as number,
    clearTimeout: (id) => globalThis.clearTimeout(id),
    requestAnimationFrame: (callback) => {
      if (globalRef.requestAnimationFrame) return globalRef.requestAnimationFrame(() => callback());
      return globalThis.setTimeout(callback, 16) as unknown as number;
    },
    cancelAnimationFrame: (id) => {
      if (globalRef.cancelAnimationFrame) globalRef.cancelAnimationFrame(id);
      else globalThis.clearTimeout(id);
    },
  };
}

function schedulerNow(scheduler: CombatScheduler): number | null {
  return scheduler.now ? scheduler.now() : null;
}

export function combatEventDelay(previous: CombatEvent, next: CombatEvent, speed: number): number {
  const ticks = Math.max(1, next.tick - previous.tick);
  return Math.round((ticks * COMBAT_EVENT_DELAY_MS) / speed);
}

/** Schedules a finite event stream. It owns every timer and frame it creates. */
export class CombatTimeline {
  private readonly scheduler: CombatScheduler;
  private readonly onEvent: (event: CombatEvent) => void;
  private readonly onComplete?: () => void;
  private events: CombatEvent[] = [];
  private index = 0;
  private speed = 1;
  private timerId: number | null = null;
  private frameId: number | null = null;
  private scheduledAt: number | null = null;
  private scheduledDelay = 0;
  private paused = false;
  private running = false;
  private disposed = false;
  private reducedMotion = false;

  constructor(options: CombatTimelineOptions) {
    this.scheduler = options.scheduler ?? defaultScheduler();
    this.onEvent = options.onEvent;
    this.onComplete = options.onComplete;
  }

  start(events: CombatEvent[], options: { reducedMotion: boolean; speed: number }): void {
    if (this.disposed) return;
    this.clearPending();
    this.events = events;
    this.index = 0;
    this.speed = options.speed;
    this.reducedMotion = options.reducedMotion;
    this.paused = false;
    this.running = events.length > 0;
    if (!this.running) {
      this.onComplete?.();
      return;
    }
    if (this.reducedMotion) {
      for (const event of events) this.onEvent(event);
      this.index = events.length;
      this.running = false;
      this.onComplete?.();
      return;
    }
    this.emitCurrent();
    this.scheduleNext();
  }

  pause(): void {
    if (!this.running || this.paused) return;
    this.paused = true;
    const now = schedulerNow(this.scheduler);
    if (now != null && this.timerId != null && this.scheduledAt != null) {
      this.scheduledDelay = Math.max(0, this.scheduledAt + this.scheduledDelay - now);
    }
    this.clearPending();
  }

  resume(): void {
    if (!this.running || !this.paused || this.disposed) return;
    this.paused = false;
    this.scheduleNext(this.scheduledDelay ?? undefined);
  }

  setSpeed(speed: number): void {
    if (!(speed === 0.5 || speed === 1 || speed === 2 || speed === 4)) return;
    const wasScheduled = this.timerId != null;
    if (this.paused && this.speed !== speed && this.scheduledDelay > 0) {
      this.scheduledDelay = Math.round(this.scheduledDelay * this.speed / speed);
    }
    this.speed = speed;
    if (wasScheduled && !this.paused) {
      this.clearPending();
      this.scheduleNext();
    }
  }

  /** A preference change finishes the semantic stream immediately and owns no timers. */
  setReducedMotion(reduced: boolean): void {
    if (this.reducedMotion === reduced || this.disposed) return;
    this.reducedMotion = reduced;
    if (!reduced || !this.running) return;
    this.clearPending();
    while (this.running && this.index < this.events.length) this.emitCurrent();
    this.paused = false;
  }

  skipToEnd(): void {
    if (this.disposed) return;
    if (!this.running && this.index >= this.events.length) return;
    this.clearPending();
    while (this.running && this.index < this.events.length) this.emitCurrent();
    this.running = false;
    this.paused = false;
    // emitCurrent owns completion when the final event is emitted.
    if (this.index < this.events.length) this.onComplete?.();
  }

  dispose(): void {
    this.clearPending();
    this.events = [];
    this.index = 0;
    this.running = false;
    this.paused = false;
    this.disposed = true;
  }

  private emitCurrent(): void {
    const event = this.events[this.index];
    if (!event) return;
    this.index += 1;
    this.onEvent(event);
    if (this.index >= this.events.length) {
      this.running = false;
      this.onComplete?.();
    }
  }

  private scheduleNext(delayOverride?: number): void {
    if (!this.running || this.paused || this.disposed || this.index >= this.events.length) return;
    const previous = this.events[this.index - 1];
    const next = this.events[this.index];
    if (!previous || !next) return;
    const delay = delayOverride ?? combatEventDelay(previous, next, this.speed);
    this.scheduledDelay = delay;
    this.scheduledAt = schedulerNow(this.scheduler);
    this.timerId = this.scheduler.setTimeout(() => {
      this.timerId = null;
      this.scheduledAt = null;
      this.scheduledDelay = 0;
      this.frameId = this.scheduler.requestAnimationFrame(() => {
        this.frameId = null;
        this.emitCurrent();
        this.scheduleNext();
      });
    }, delay);
  }

  private clearPending(): void {
    if (this.timerId != null) this.scheduler.clearTimeout(this.timerId);
    if (this.frameId != null) this.scheduler.cancelAnimationFrame(this.frameId);
    this.timerId = null;
    this.frameId = null;
  }
}
