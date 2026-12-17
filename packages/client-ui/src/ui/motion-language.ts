/** Shared motion language: finite, deterministic, and safe to disable. */
export const MOTION_EASING = "cubic-bezier(0.2, 0, 0, 1)";

export const MOTION_DURATIONS = {
  feedback: 120,
  interaction: 180,
  panel: 260,
  phase: 420,
  castMin: 360,
  castMax: 520,
} as const;

export type MotionSetting = "system" | "reduce" | "full";
export type MotionMedia = {
  matches: boolean;
  addEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void;
  removeEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void;
};
export type MotionStorage = {
  get: (key: string) => string | undefined;
  set: (key: string, value: string) => unknown;
};

const PREFERENCE_KEY = "tft-motion-preference";

/** Resolves system and local motion choices and notifies consumers immediately. */
export class MotionPreference {
  private setting: MotionSetting;
  private readonly media?: MotionMedia;
  private readonly storage?: MotionStorage;
  private systemReduced: boolean;
  private readonly listeners = new Set<(reduced: boolean) => void>();
  private readonly onMediaChange = (event: { matches: boolean }): void => {
    this.systemReduced = event.matches;
    this.notify();
  };

  constructor(media?: MotionMedia, storage?: MotionStorage) {
    this.media = media;
    this.storage = storage;
    this.systemReduced = media?.matches === true;
    const saved = storage?.get(PREFERENCE_KEY);
    this.setting = saved === "reduce" || saved === "full" ? saved : "system";
    media?.addEventListener?.("change", this.onMediaChange);
  }

  get reduced(): boolean {
    return this.setting === "reduce" || (this.setting === "system" && this.systemReduced);
  }

  set(setting: MotionSetting): void {
    if (this.setting === setting) return;
    this.setting = setting;
    if (setting === "system") this.storage?.set(PREFERENCE_KEY, "system");
    else this.storage?.set(PREFERENCE_KEY, setting);
    this.notify();
  }

  subscribe(listener: (reduced: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.media?.removeEventListener?.("change", this.onMediaChange);
    this.listeners.clear();
  }

  private notify(): void {
    const reduced = this.reduced;
    for (const listener of this.listeners) listener(reduced);
  }
}
