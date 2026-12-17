import test from "node:test";
import assert from "node:assert/strict";
import {
  COMBAT_MAX_TICKS,
  PERFORMANCE_BUDGETS,
  createPerformanceBudgetMonitor,
} from "./performanceBudget.ts";

test("performance budgets expose bounded DOM, timers, long tasks and combat limits", () => {
  assert.ok(PERFORMANCE_BUDGETS.domNodes > 0);
  assert.ok(PERFORMANCE_BUDGETS.activeTimers > 0);
  assert.ok(PERFORMANCE_BUDGETS.longTasks >= 0);
  assert.equal(COMBAT_MAX_TICKS, 600);

  const monitor = createPerformanceBudgetMonitor();
  for (let index = 0; index < COMBAT_MAX_TICKS; index += 1) monitor.recordCombatTick();
  assert.equal(monitor.snapshot().combatTicks, COMBAT_MAX_TICKS);
  assert.equal(monitor.snapshot().combatWithinBudget, true);
  monitor.recordCombatTick();
  assert.equal(monitor.snapshot().combatWithinBudget, false);
});

test("combat tick samples use the highest observed simulation tick, not event count", () => {
  const monitor = createPerformanceBudgetMonitor();
  monitor.recordCombatTick(0);
  monitor.recordCombatTick(0);
  monitor.recordCombatTick(599);
  assert.equal(monitor.snapshot().combatTicks, COMBAT_MAX_TICKS);
  assert.equal(monitor.snapshot().combatWithinBudget, true);
  monitor.recordCombatTick(600);
  assert.equal(monitor.snapshot().combatTicks, COMBAT_MAX_TICKS + 1);
  assert.equal(monitor.snapshot().combatWithinBudget, false);
});

test("performance monitor tracks timers and long tasks without requiring browser observers", () => {
  const monitor = createPerformanceBudgetMonitor();
  const timer = monitor.trackTimer();
  monitor.recordLongTask(60);
  assert.equal(monitor.snapshot().activeTimers, 1);
  assert.equal(monitor.snapshot().longTasks, 1);
  monitor.untrackTimer(timer);
  assert.equal(monitor.snapshot().activeTimers, 0);
});
