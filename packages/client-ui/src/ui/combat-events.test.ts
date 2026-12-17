import test from "node:test";
import assert from "node:assert/strict";
import type { CombatEvent } from "../types.ts";
import {
  combatEventsFingerprint,
  combatResultWinner,
  createCombatPresenter,
  feedbackForCombatEvent,
  feedbackForEngineEvent,
  type CombatPresenterScene,
  type CombatScheduler,
} from "./combat-events.ts";
import type { MatchSnapshot } from "../types.ts";
import { combatEffectClass } from "./combat-scene.ts";
import { CombatTimeline } from "./combat-timeline.ts";

function event(overrides: Partial<CombatEvent> = {}): CombatEvent {
  return {
    sequence: 0,
    tick: 0,
    source: 1,
    target: 2,
    effect_type: "DAMAGE",
    amount: 5,
    remaining_hp: 95,
    remaining_shield: 0,
    ...overrides,
  };
}

function snapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    phase: "shop",
    round: 1,
    players: [],
    state_hash: "1",
    winner_player: null,
    ...overrides,
  };
}

class FakeScheduler implements CombatScheduler {
  nowMs = 0;
  nextId = 1;
  timers = new Map<number, { at: number; callback: () => void }>();
  frames = new Map<number, () => void>();

  setTimeout(callback: () => void, delay: number): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + delay, callback });
    return id;
  }

  clearTimeout(id: number): void {
    this.timers.delete(id);
  }

  requestAnimationFrame(callback: () => void): number {
    const id = this.nextId++;
    this.frames.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      const pending = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort(([, left], [, right]) => left.at - right.at)[0];
      if (!pending) break;
      const [id, timer] = pending;
      this.timers.delete(id);
      this.nowMs = timer.at;
      timer.callback();
      this.flushFrames();
    }
    this.nowMs = target;
  }

  flushFrames(): void {
    const callbacks = [...this.frames.values()];
    this.frames.clear();
    callbacks.forEach((callback) => callback());
  }

  fireNextTimerWithoutFrames(): void {
    const pending = [...this.timers.entries()]
      .sort(([, left], [, right]) => left.at - right.at)[0];
    assert.ok(pending, "expected a pending timer");
    const [id, timer] = pending;
    this.timers.delete(id);
    this.nowMs = timer.at;
    timer.callback();
  }
}

function sceneSpy(): CombatPresenterScene & { events: CombatEvent[]; diagnostics: string[]; pre: MatchSnapshot[]; final: MatchSnapshot[] } {
  const spy = {
    events: [] as CombatEvent[],
    diagnostics: [] as string[],
    pre: [] as MatchSnapshot[],
    final: [] as MatchSnapshot[],
    reset() { this.events = []; },
    renderPreCombat(value: MatchSnapshot) { this.pre.push(value); },
    renderFinalSnapshot(value: MatchSnapshot) { this.final.push(value); },
    renderEvent(value: CombatEvent) { this.events.push(value); },
    renderDiagnostic(message: string) { this.diagnostics.push(message); },
    setPaused(_paused: boolean) {},
    setSpeed(_speed: number) {},
    setReducedMotion(_reduced: boolean) {},
  };
  return spy;
}

test("presents pre-combat snapshot, ordered events, and final snapshot as one stream", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const presenter = createCombatPresenter(null, { scheduler, scene });
  const pre = snapshot();
  const final = snapshot({ phase: "match_end", winner_player: 0, state_hash: "2" });

  presenter.start({ preCombatSnapshot: pre, events: [event({ sequence: 2 }), event({ sequence: 1 })], finalSnapshot: final }, { reducedMotion: true, speed: 1 });

  assert.deepEqual(scene.pre, [pre]);
  assert.deepEqual(scene.events.map((value) => value.sequence), [1, 2]);
  assert.deepEqual(scene.final, [final]);
});

test("uses the last resolved combat result after the engine advances to the next shop", () => {
  const resolved = Object.assign(snapshot({ phase: "shop" }), {
    last_combat_result: { winner_player: 1 },
  }) as MatchSnapshot;

  assert.equal(combatResultWinner(resolved), 1);
  assert.equal(combatResultWinner(snapshot({ phase: "match_end", winner_player: 0 })), 0);
  assert.equal(combatResultWinner(snapshot()), undefined);
});

test("reports simulation ticks once per event without changing presentation order", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const ticks: number[] = [];
  const presenter = createCombatPresenter(null, { scheduler, scene, onCombatTick: (tick) => ticks.push(tick) });

  presenter.start([event({ sequence: 2, tick: 9 }), event({ sequence: 1, tick: 9 }), event({ sequence: 3, tick: 12 })], { reducedMotion: true, speed: 1 });

  assert.deepEqual(ticks, [9, 9, 12]);
  assert.deepEqual(scene.events.map((value) => value.sequence), [1, 2, 3]);
});

test("maps combat and engine feedback to affected instance IDs", () => {
  assert.deepEqual(feedbackForCombatEvent(event({ source: 7, target: 9 })).affectedInstanceIds, [7, 9]);
  assert.equal(feedbackForCombatEvent(event({ effect_type: "DAMAGE", target: 9, remaining_hp: 0 })).kind, "death");
  assert.deepEqual(feedbackForEngineEvent({ type: "unit_bought", instance_id: 4 }).affectedInstanceIds, [4]);
  assert.equal(feedbackForEngineEvent({ type: "unit_placed", instance_id: 4 }).kind, "place");
  assert.equal(feedbackForEngineEvent({ type: "unit_sold", instance_id: 4 }).kind, "sell");
  assert.equal(feedbackForEngineEvent({ type: "match_ended" }).kind, "result");
});

test("orders same-tick combat events by sequence without mutating the input", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const source = [
    event({ sequence: 4, tick: 9, amount: 4 }),
    event({ sequence: 2, tick: 9, amount: 2 }),
    event({ sequence: 3, tick: 9, amount: 3 }),
  ];
  const original = source.map((value) => value.sequence);
  const presenter = createCombatPresenter(null, { scheduler, scene });

  presenter.start(source, { reducedMotion: true, speed: 1 });

  assert.deepEqual(source.map((value) => value.sequence), original);
  assert.deepEqual(scene.events.map((value) => value.sequence), [2, 3, 4]);
});

test("scales the delay between events with playback speed", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const presenter = createCombatPresenter(null, { scheduler, scene });

  presenter.start([
    event({ sequence: 0, tick: 0 }),
    event({ sequence: 1, tick: 2 }),
  ], { reducedMotion: false, speed: 1 });
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(239);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(1);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0, 1]);

  presenter.start([
    event({ sequence: 0, tick: 0 }),
    event({ sequence: 1, tick: 2 }),
  ], { reducedMotion: false, speed: 2 });
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(119);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(1);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0, 1]);

  presenter.start([
    event({ sequence: 0, tick: 0 }),
    event({ sequence: 1, tick: 4 }),
  ], { reducedMotion: false, speed: 1 });
  presenter.pause();
  presenter.setSpeed(4);
  scheduler.advance(119);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(1);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  presenter.resume();
  scheduler.advance(119);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(1);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0, 1]);
});

test("does not reintroduce the full delay when pausing between timer and RAF", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const presenter = createCombatPresenter(null, { scheduler, scene });

  presenter.start([
    event({ sequence: 0, tick: 0 }),
    event({ sequence: 1, tick: 2 }),
  ], { reducedMotion: false, speed: 1 });
  scheduler.fireNextTimerWithoutFrames();
  presenter.pause();
  presenter.resume();

  scheduler.advance(0);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0, 1]);
});

test("fingerprints every combat event field without serializing the event array", () => {
  const fields: Array<keyof CombatEvent> = [
    "sequence",
    "tick",
    "source",
    "target",
    "effect_type",
    "amount",
    "remaining_hp",
    "remaining_shield",
  ];
  const baseline = [event({ sequence: 1 }), event({ sequence: 2, tick: 3 })];
  assert.equal(combatEventsFingerprint(baseline), combatEventsFingerprint(baseline));
  for (const field of fields) {
    const changed = baseline.map((value) => ({ ...value }));
    const value = changed[1]!;
    if (field === "effect_type") value[field] = "HEAL";
    else value[field] = (Number(value[field]) || 0) + 1;
    assert.notEqual(combatEventsFingerprint(baseline), combatEventsFingerprint(changed), field);
  }
});

test("maps unknown effect types to a fixed CSS class", () => {
  assert.equal(combatEffectClass("DAMAGE"), "combat-damage");
  assert.equal(combatEffectClass("future effect with spaces"), "combat-unknown");
});

test("diagnoses unknown event kinds while keeping them in the presentation stream", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const diagnostics: string[] = [];
  const presenter = createCombatPresenter(null, {
    scheduler,
    scene,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.message),
  });

  presenter.start([event({ effect_type: "FUTURE_EFFECT" })], { reducedMotion: true, speed: 1 });

  assert.equal(scene.events.length, 1);
  assert.match(scene.diagnostics[0] ?? "", /FUTURE_EFFECT/);
  assert.match(diagnostics[0] ?? "", /FUTURE_EFFECT/);
});

test("pause, resume, reduced motion and dispose control timers and frames", () => {
  const scheduler = new FakeScheduler();
  const scene = sceneSpy();
  const presenter = createCombatPresenter(null, { scheduler, scene });

  presenter.start([
    event({ sequence: 0, tick: 0 }),
    event({ sequence: 1, tick: 3 }),
  ], { reducedMotion: false, speed: 1 });
  presenter.pause();
  scheduler.advance(1000);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  presenter.resume();
  scheduler.advance(359);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
  scheduler.advance(1);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0, 1]);

  presenter.start([
    event({ sequence: 0, tick: 0 }),
    event({ sequence: 1, tick: 3 }),
  ], { reducedMotion: false, speed: 1 });
  presenter.start([event({ sequence: 0, tick: 0 })], { reducedMotion: true, speed: 4 });
  assert.equal(scheduler.timers.size, 0);
  assert.equal(scheduler.frames.size, 0);
  presenter.dispose();
  scheduler.advance(2000);
  assert.equal(scheduler.timers.size, 0);
  assert.equal(scheduler.frames.size, 0);
  assert.deepEqual(scene.events.map((value) => value.sequence), [0]);
});

test("skipToEnd completes only once", () => {
  const scheduler = new FakeScheduler();
  const events = [event({ sequence: 0 }), event({ sequence: 1, tick: 2 })];
  let completed = 0;
  const emitted: number[] = [];
  const timeline = new CombatTimeline({
    scheduler,
    onEvent: (value) => emitted.push(value.sequence),
    onComplete: () => { completed += 1; },
  });
  timeline.start(events, { reducedMotion: false, speed: 1 });
  timeline.skipToEnd();
  timeline.skipToEnd();
  assert.deepEqual(emitted, [0, 1]);
  assert.equal(completed, 1);
});
