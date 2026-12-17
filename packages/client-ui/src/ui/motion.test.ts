import assert from "node:assert/strict";
import test from "node:test";
import { MotionController, type MotionNode, type MotionScheduler } from "./motion.ts";
import { MOTION_DURATIONS, MOTION_EASING, MotionPreference } from "./motion-language.ts";

class FakeScheduler implements MotionScheduler {
  now = 0;
  next = 1;
  timers = new Map<number, { at: number; callback: () => void }>();
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout> { const id = this.next++; this.timers.set(id, { at: this.now + delay, callback }); return id as ReturnType<typeof setTimeout>; }
  clearTimeout(handle: ReturnType<typeof setTimeout>): void { this.timers.delete(handle as unknown as number); }
  advance(ms: number): void { this.now += ms; for (const [id, timer] of [...this.timers]) if (timer.at <= this.now) { this.timers.delete(id); timer.callback(); } }
}

function node(): MotionNode & { classes: Set<string> } {
  const classes = new Set<string>();
  return { classes, classList: { add: (...names) => names.forEach((name) => classes.add(name)), remove: (...names) => names.forEach((name) => classes.delete(name)) } };
}

test("replaces only the same entity motion and cleans its timer", () => {
  const scheduler = new FakeScheduler();
  const controller = new MotionController(scheduler);
  const first = node(); const second = node();
  controller.play("unit:1", first, "motion-buy", 120);
  controller.play("unit:2", second, "motion-place", 200);
  controller.play("unit:1", first, "motion-sell", 120);
  assert.deepEqual([...first.classes], ["motion-sell"]);
  assert.deepEqual([...second.classes], ["motion-place"]);
  assert.equal(scheduler.timers.size, 2);
  scheduler.advance(120);
  assert.deepEqual([...first.classes], []);
  assert.deepEqual([...second.classes], ["motion-place"]);
});

test("dispose cancels all scheduled motions and removes classes", () => {
  const scheduler = new FakeScheduler();
  const controller = new MotionController(scheduler);
  const first = node(); const second = node();
  controller.play("a", first, "motion-buy", 350); controller.play("b", second, "motion-place", 350);
  controller.dispose();
  assert.equal(scheduler.timers.size, 0);
  assert.deepEqual([...first.classes], []); assert.deepEqual([...second.classes], []);
});

test("uses deterministic motion language and reduced mode cancels displacement", () => {
  assert.equal(MOTION_EASING, "cubic-bezier(0.2, 0, 0, 1)");
  assert.deepEqual(MOTION_DURATIONS, { feedback: 120, interaction: 180, panel: 260, phase: 420, castMin: 360, castMax: 520 });
  const scheduler = new FakeScheduler();
  const controller = new MotionController(scheduler);
  const target = node();
  controller.play("unit:1", target, "motion-cast", MOTION_DURATIONS.castMin);
  controller.setReducedMotion(true);
  assert.deepEqual([...target.classes], []);
  assert.equal(scheduler.timers.size, 0);
  controller.play("unit:1", target, "motion-cast", MOTION_DURATIONS.castMin);
  assert.deepEqual([...target.classes], []);
});

test("local motion preference reacts to media changes and explicit local override", () => {
  let listener: ((event: { matches: boolean }) => void) | undefined;
  const media = { matches: false, addEventListener: (_: string, callback: (event: { matches: boolean }) => void) => { listener = callback; }, removeEventListener: () => {} };
  const storage = new Map<string, string>();
  const preference = new MotionPreference(media, storage);
  assert.equal(preference.reduced, false);
  listener?.({ matches: true });
  assert.equal(preference.reduced, true);
  preference.set("full");
  listener?.({ matches: true });
  assert.equal(preference.reduced, false);
  assert.equal(storage.get("tft-motion-preference"), "full");
  preference.dispose();
});
