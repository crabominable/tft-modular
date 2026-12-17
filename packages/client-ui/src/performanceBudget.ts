/** Explicit, measurable budgets for the warm-offline client and long combats. */
export const COMBAT_MAX_TICKS = 600;

export const PERFORMANCE_BUDGETS = {
  domNodes: 3_500,
  activeTimers: 128,
  longTasks: 8,
  longTaskDurationMs: 50,
  combatTicks: COMBAT_MAX_TICKS,
} as const;

export type PerformanceBudgetSnapshot = {
  domNodes: number;
  activeTimers: number;
  longTasks: number;
  combatTicks: number;
  domWithinBudget: boolean;
  timersWithinBudget: boolean;
  longTasksWithinBudget: boolean;
  combatWithinBudget: boolean;
};

export type PerformanceBudgetMonitor = {
  trackTimer(): number;
  untrackTimer(id: number): void;
  recordLongTask(durationMs: number): void;
  /** Record a simulation tick, or advance by one when no tick is supplied. */
  recordCombatTick(tick?: number): void;
  snapshot(): PerformanceBudgetSnapshot;
  disconnect(): void;
};

export function createPerformanceBudgetMonitor(documentRef?: Document, performanceRef?: Performance): PerformanceBudgetMonitor {
  let nextTimerId = 1;
  const timers = new Set<number>();
  let longTasks = 0;
  let combatTicks = 0;
  let observer: PerformanceObserver | null = null;
  const readDomNodes = (): number => documentRef?.querySelectorAll("*").length ?? 0;
  const performanceObject = performanceRef ?? (typeof performance !== "undefined" ? performance : undefined);

  if (typeof PerformanceObserver !== "undefined" && performanceObject) {
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration >= PERFORMANCE_BUDGETS.longTaskDurationMs) longTasks += 1;
        }
      });
      observer.observe({ type: "longtask", buffered: true });
    } catch {
      observer = null;
    }
  }

  return {
    trackTimer(): number {
      const id = nextTimerId++;
      timers.add(id);
      return id;
    },
    untrackTimer(id: number): void { timers.delete(id); },
    recordLongTask(durationMs: number): void {
      if (durationMs >= PERFORMANCE_BUDGETS.longTaskDurationMs) longTasks += 1;
    },
    recordCombatTick(tick?: number): void {
      // A combat tick can emit more than one effect event. Track the observed
      // span instead of counting events, otherwise a busy tick would exhaust
      // the 600-tick budget even though the simulation stayed within it.
      if (tick == null) combatTicks += 1;
      else if (Number.isFinite(tick) && tick >= 0) combatTicks = Math.max(combatTicks, Math.floor(tick) + 1);
    },
    snapshot(): PerformanceBudgetSnapshot {
      const domNodes = readDomNodes();
      const activeTimers = timers.size;
      return {
        domNodes,
        activeTimers,
        longTasks,
        combatTicks,
        domWithinBudget: domNodes <= PERFORMANCE_BUDGETS.domNodes,
        timersWithinBudget: activeTimers <= PERFORMANCE_BUDGETS.activeTimers,
        longTasksWithinBudget: longTasks <= PERFORMANCE_BUDGETS.longTasks,
        combatWithinBudget: combatTicks <= PERFORMANCE_BUDGETS.combatTicks,
      };
    },
    disconnect(): void { observer?.disconnect(); observer = null; },
  };
}

/** Start local-only observation in production; no data leaves the browser. */
export function installPerformanceBudgetMonitor(documentRef: Document = document, performanceRef: Performance = performance): PerformanceBudgetMonitor {
  return createPerformanceBudgetMonitor(documentRef, performanceRef);
}
