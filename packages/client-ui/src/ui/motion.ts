export type MotionNode = { classList: { add: (...tokens: string[]) => void; remove: (...tokens: string[]) => void } };
export type MotionScheduler = {
  setTimeout: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
};

type ActiveMotion = { node: MotionNode; className: string; handle: ReturnType<typeof setTimeout> };
const defaultScheduler: MotionScheduler = {
  setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

/** One cancellable animation per semantic entity; never leaks timers. */
export class MotionController {
  private readonly active = new Map<string, ActiveMotion>();
  private readonly scheduler: MotionScheduler;
  private reducedMotion = false;
  constructor(scheduler: MotionScheduler = defaultScheduler) { this.scheduler = scheduler; }
  play(key: string, node: MotionNode, className: string, duration = 200): void {
    if (this.reducedMotion) return;
    this.cancel(key);
    node.classList.add(className);
    const handle = this.scheduler.setTimeout(() => {
      node.classList.remove(className);
      this.active.delete(key);
    }, duration);
    this.active.set(key, { node, className, handle });
  }
  cancel(key: string): void {
    const motion = this.active.get(key);
    if (!motion) return;
    this.scheduler.clearTimeout(motion.handle);
    motion.node.classList.remove(motion.className);
    this.active.delete(key);
  }
  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) this.dispose();
  }
  dispose(): void { for (const key of [...this.active.keys()]) this.cancel(key); }
}
