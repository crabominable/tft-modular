import { append, makeElement, replaceChildrenPreservingFocus } from "./dom.ts";

export type GameState = "boot" | "shop" | "combat" | "result" | "mod-loading" | "error";

export type GameStateInput = {
  phase: "shop" | "combat" | "match_end" | null;
  modLoading?: boolean;
  error?: string | null;
};

export function deriveGameState(input: GameStateInput): GameState {
  if (input.error) return "error";
  if (input.modLoading) return "mod-loading";
  if (input.phase === "combat") return "combat";
  if (input.phase === "match_end") return "result";
  if (input.phase === "shop") return "shop";
  return "boot";
}

export type GameFlowAction =
  | { type: "load-start" }
  | { type: "load-succeeded" }
  | { type: "load-failed"; message: string }
  | { type: "load-fallback" }
  | { type: "retry" }
  | { type: "enter-combat" }
  | { type: "match-ended" }
  | { type: "restart" };

/** Small pure state machine used by boot/load/restart UI and tests. */
export class GameFlowMachine {
  state: GameState = "boot";
  error: string | null = null;

  set(state: GameState, error: string | null = null): GameState {
    this.state = state;
    this.error = error;
    return state;
  }

  dispatch(action: GameFlowAction): GameState {
    switch (action.type) {
      case "load-start":
        this.error = null;
        this.state = "mod-loading";
        break;
      case "load-succeeded":
      case "load-fallback":
        this.error = null;
        this.state = "shop";
        break;
      case "load-failed":
        this.error = action.message;
        this.state = "error";
        break;
      case "retry":
        if (this.state === "error") {
          this.error = null;
          this.state = "mod-loading";
        }
        break;
      case "enter-combat":
        if (this.state === "shop") this.state = "combat";
        break;
      case "match-ended":
        if (this.state === "combat") this.state = "result";
        break;
      case "restart":
        if (this.state === "result" || this.state === "error") {
          this.error = null;
          this.state = "shop";
        }
        break;
    }
    return this.state;
  }
}

export type OnboardingStepId = "buy" | "place" | "end-shop" | "result";
export type OnboardingStep = {
  id: OnboardingStepId;
  title: string;
  instruction: string;
  actionLabel: string;
};

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  { id: "buy", title: "Compre uma unidade", instruction: "Escolha uma oferta na loja para colocar uma unidade no banco.", actionLabel: "Marcar compra" },
  { id: "place", title: "Monte o campo", instruction: "Selecione a unidade no banco e escolha uma casa livre no tabuleiro.", actionLabel: "Marcar posicionamento" },
  { id: "end-shop", title: "Encerre a loja", instruction: "Quando estiver pronto, confirme para enviar seu campo ao combate.", actionLabel: "Marcar loja pronta" },
  { id: "result", title: "Leia o resultado", instruction: "Observe vida, dano e ouro; depois siga para a próxima rodada.", actionLabel: "Marcar resultado" },
];

export const ONBOARDING_STORAGE_KEY = "tft-modular:onboarding:v1";

export interface OnboardingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

type StoredOnboarding = {
  version: 1;
  dismissed: boolean;
  completed: OnboardingStepId[];
};

export type OnboardingSnapshot = {
  dismissed: boolean;
  visible: boolean;
  completed: OnboardingStepId[];
  current: OnboardingStep | null;
  progress: number;
};

function browserStorage(): OnboardingStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function validStep(value: unknown): value is OnboardingStepId {
  return ONBOARDING_STEPS.some((step) => step.id === value);
}

function readStored(storage: OnboardingStorage | null): StoredOnboarding {
  if (!storage) return { version: 1, dismissed: false, completed: [] };
  try {
    const raw = storage.getItem(ONBOARDING_STORAGE_KEY);
    if (!raw) return { version: 1, dismissed: false, completed: [] };
    const value = JSON.parse(raw) as Partial<StoredOnboarding>;
    if (value.version !== 1 || typeof value.dismissed !== "boolean" || !Array.isArray(value.completed)) {
      return { version: 1, dismissed: false, completed: [] };
    }
    const completed: OnboardingStepId[] = [];
    for (const step of ONBOARDING_STEPS) {
      if (value.completed.length > completed.length && value.completed[completed.length] === step.id) completed.push(step.id);
      else break;
    }
    return { version: 1, dismissed: value.dismissed, completed: [...new Set(completed)] };
  } catch {
    return { version: 1, dismissed: false, completed: [] };
  }
}

export class OnboardingController {
  private readonly storage: OnboardingStorage | null;
  private dismissed: boolean;
  private completed: OnboardingStepId[];

  constructor(storage: OnboardingStorage | null = browserStorage()) {
    this.storage = storage;
    const stored = readStored(storage);
    this.dismissed = stored.dismissed;
    this.completed = stored.completed;
  }

  snapshot(): OnboardingSnapshot {
    const current = ONBOARDING_STEPS.find((step) => !this.completed.includes(step.id)) ?? null;
    return {
      dismissed: this.dismissed,
      visible: !this.dismissed,
      completed: [...this.completed],
      current,
      progress: Math.round((this.completed.length / ONBOARDING_STEPS.length) * 100),
    };
  }

  complete(stepId: OnboardingStepId): OnboardingSnapshot {
    const current = this.snapshot().current;
    if (current?.id !== stepId) return this.snapshot();
    this.completed = [...this.completed, stepId];
    if (this.completed.length === ONBOARDING_STEPS.length) this.dismissed = true;
    this.persist();
    return this.snapshot();
  }

  completeCurrent(): OnboardingSnapshot {
    const current = this.snapshot().current;
    return current ? this.complete(current.id) : this.snapshot();
  }

  dismiss(): OnboardingSnapshot {
    this.dismissed = true;
    this.persist();
    return this.snapshot();
  }

  reopen(): OnboardingSnapshot {
    this.dismissed = false;
    this.persist();
    return this.snapshot();
  }

  reset(): OnboardingSnapshot {
    this.dismissed = false;
    this.completed = [];
    this.persist();
    return this.snapshot();
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      const value: StoredOnboarding = { version: 1, dismissed: this.dismissed, completed: this.completed };
      this.storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(value));
    } catch {
      // Private browsing and quota errors must never block the game loop.
    }
  }
}

export type OnboardingRenderContext = {
  gameState: GameState;
  result?: "victory" | "defeat" | "draw";
  error?: string | null;
  nextAction?: string;
  onNext: () => void;
  onDismiss: () => void;
  onReopen: () => void;
  onRestart: () => void;
};

const STATE_LABELS: Record<GameState, string> = {
  boot: "Inicializando",
  shop: "Planejamento",
  combat: "Combate",
  result: "Resultado",
  "mod-loading": "Carregando mod",
  error: "Atenção",
};

export function renderOnboarding(root: HTMLElement, progress: OnboardingSnapshot, context: OnboardingRenderContext): void {
  const documentRef = root.ownerDocument;
  replaceChildrenPreservingFocus(root, () => {
    const fragment = documentRef.createDocumentFragment();
    const state = makeElement(documentRef, "span", "game-state-chip", STATE_LABELS[context.gameState]);
    state.dataset.gameState = context.gameState;
    state.setAttribute("role", "status");
    append(fragment, state);

    if (context.gameState === "mod-loading" || context.gameState === "error") {
      const statePanel = makeElement(documentRef, "section", "flow-state-panel tactical-panel");
      statePanel.setAttribute("aria-live", context.gameState === "error" ? "assertive" : "polite");
      const title = context.gameState === "error" ? "Não foi possível carregar o mod" : "Preparando a partida";
      const message = context.error || (context.gameState === "error" ? "Tente novamente ou use o pack de fallback." : "Validando regras e preparando o tabuleiro…");
      append(statePanel, makeElement(documentRef, "strong", undefined, title), makeElement(documentRef, "p", undefined, message));
      append(fragment, statePanel);
    }

    if (context.gameState === "result" && context.result) {
      const resultPanel = makeElement(documentRef, "section", `result-feedback tactical-panel ${context.result}`);
      const title = context.result === "victory" ? "VITÓRIA" : context.result === "defeat" ? "DERROTA" : "EMPATE";
      append(resultPanel, makeElement(documentRef, "strong", "result-title", title), makeElement(documentRef, "p", undefined, context.nextAction ?? "Próxima rodada: reinicie a partida quando estiver pronto."));
      const restart = makeElement(documentRef, "button", "btn-tft tactical-button", "Jogar novamente") as HTMLButtonElement;
      restart.type = "button";
      restart.dataset.onboardingRestart = "true";
      restart.addEventListener("click", context.onRestart);
      append(resultPanel, restart);
      append(fragment, resultPanel);
    }

    if (progress.visible) {
      const panel = makeElement(documentRef, "section", "onboarding-panel tactical-panel");
      panel.setAttribute("aria-labelledby", "onboarding-title");
      const heading = makeElement(documentRef, "div", "onboarding-heading");
      append(heading, makeElement(documentRef, "strong", undefined, "PRIMEIRA MISSÃO"), makeElement(documentRef, "span", undefined, `${progress.completed.length}/${ONBOARDING_STEPS.length}`));
      const title = makeElement(documentRef, "h2", undefined, progress.current?.title ?? "Você está pronto");
      title.id = "onboarding-title";
      const instruction = makeElement(documentRef, "p", undefined, progress.current?.instruction ?? "Você já conhece o ciclo. Reabra este guia quando quiser.");
      const progressBar = makeElement(documentRef, "div", "onboarding-progress");
      progressBar.setAttribute("role", "progressbar");
      progressBar.setAttribute("aria-label", "Progresso do onboarding");
      progressBar.setAttribute("aria-valuemin", "0");
      progressBar.setAttribute("aria-valuemax", "100");
      progressBar.setAttribute("aria-valuenow", String(progress.progress));
      const fill = makeElement(documentRef, "i");
      fill.style.width = `${progress.progress}%`;
      append(progressBar, fill);
      const actions = makeElement(documentRef, "div", "onboarding-actions");
      if (progress.current) {
        const waiting = makeElement(documentRef, "span", "onboarding-waiting", `Aguardando: ${progress.current.actionLabel.toLowerCase()}`);
        waiting.setAttribute("role", "status");
        waiting.setAttribute("aria-live", "polite");
        append(actions, waiting);
      }
      const dismiss = makeElement(documentRef, "button", "onboarding-dismiss", "Dispensar guia") as HTMLButtonElement;
      dismiss.type = "button";
      dismiss.setAttribute("data-focus-key", "onboarding:dismiss");
      dismiss.addEventListener("click", context.onDismiss);
      append(actions, dismiss);
      append(panel, heading, title, instruction, progressBar, actions);
      append(fragment, panel);
    } else {
      const reopen = makeElement(documentRef, "button", "onboarding-reopen tactical-button", "Reabrir guia") as HTMLButtonElement;
      reopen.type = "button";
      reopen.dataset.onboardingReopen = "true";
      reopen.setAttribute("data-focus-key", "onboarding:reopen");
      reopen.addEventListener("click", context.onReopen);
      append(fragment, reopen);
    }

    if (context.nextAction && context.gameState !== "result") {
      append(fragment, makeElement(documentRef, "p", "next-action", `Próxima ação: ${context.nextAction}`));
    }
    return fragment;
  });
}
