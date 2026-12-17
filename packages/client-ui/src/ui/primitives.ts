/** Typed names for the CSS contract; CSS remains the runtime source of truth. */
export const TACTICAL_TOKENS = {
  surfacePage: "var(--surface-page)",
  surfacePanel: "var(--surface-panel)",
  surfaceRaised: "var(--surface-panel-raised)",
  surfaceElevated: "var(--surface-elevated)",
  contentPrimary: "var(--content-primary)",
  contentSecondary: "var(--content-secondary)",
  contentMuted: "var(--content-muted)",
  action: "var(--accent-primary)",
  success: "var(--accent-success)",
  info: "var(--accent-info)",
  danger: "var(--accent-danger)",
  focus: "var(--border-focus)",
  fastMotion: "var(--duration-fast)",
  normalMotion: "var(--duration-normal)",
  slowMotion: "var(--duration-slow)",
  targetMin: "var(--target-min)",
} as const;

/**
 * The CSS contract is deliberately represented as three layers:
 * primitive values, semantic intent, and component decisions. Components may
 * consume semantic/component references, but must not introduce new literals.
 */
export const INTERACTION_STATES = [
  "default",
  "hover",
  "pressed",
  "focus-visible",
  "disabled",
  "loading",
  "selected",
  "error",
  "success",
] as const;

export const TACTICAL_TOKEN_LAYERS = {
  primitive: {
    color: {
      page: "#070d1f",
      surface: "#0d1933",
      surfaceRaised: "#14264a",
      primary: "#f3f7ff",
      secondary: "#b7c7e2",
      muted: "#8195b7",
      action: "#78d1ff",
      success: "#5dd8a4",
      info: "#6bc8ff",
      danger: "#ff8194",
    },
    duration: {
      feedback: "120ms",
      interaction: "180ms",
      panel: "260ms",
      scene: "420ms",
    },
    spacing: {
      1: "0.25rem",
      2: "0.5rem",
      3: "0.75rem",
      4: "1rem",
      5: "1.5rem",
      6: "2rem",
      7: "3rem",
      8: "4rem",
    },
    radius: { control: "12px", entity: "18px", stage: "24px" },
    type: {
      bodySize: "16px",
      metadataSize: "14px",
      technicalSize: "12px",
      lineHeight: "1.55",
      fonts: {
        // Bundled variable fonts are served locally and licensed under OFL 1.1.
        loaded: true,
        requestedBody: "Outfit",
        requestedDisplay: "Sora",
        requestedTechnical: "JetBrains Mono",
        body: '"Outfit", "Segoe UI", system-ui, sans-serif',
        display: '"Sora", "Segoe UI", system-ui, sans-serif',
        technical: '"Cascadia Code", Consolas, monospace',
      },
    },
  },
  semantic: {
    color: {
      surfacePage: "var(--primitive-color-page)",
      surfacePanel: "var(--primitive-color-surface)",
      surfaceRaised: "var(--primitive-color-surface-raised)",
      surfaceElevated: "var(--primitive-color-surface-raised)",
      contentPrimary: "var(--primitive-color-primary)",
      contentSecondary: "var(--primitive-color-secondary)",
      contentMuted: "var(--primitive-color-muted)",
      accentPrimary: "var(--primitive-color-action)",
      accentSuccess: "var(--primitive-color-success)",
      accentInfo: "var(--primitive-color-info)",
      accentDanger: "var(--primitive-color-danger)",
    },
    duration: {
      feedback: "var(--primitive-duration-feedback)",
      interaction: "var(--primitive-duration-interaction)",
      panel: "var(--primitive-duration-panel)",
      scene: "var(--primitive-duration-scene)",
    },
    spacing: {
      control: "var(--primitive-space-3)",
      panel: "var(--primitive-space-4)",
      section: "var(--primitive-space-6)",
    },
    radius: {
      control: "var(--primitive-radius-control)",
      entity: "var(--primitive-radius-entity)",
      stage: "var(--primitive-radius-stage)",
    },
  },
  component: {
    button: { minHeight: "var(--target-min)" },
    link: { minHeight: "var(--target-min)" },
    input: { minHeight: "var(--target-min)" },
    select: { minHeight: "var(--target-min)" },
    checkbox: { minHeight: "var(--target-min)" },
    card: { radius: "var(--radius-entity)" },
    boardCell: { minSize: "var(--target-min)" },
    toast: { duration: "var(--duration-feedback)" },
    dialog: { radius: "var(--radius-entity)" },
    dropzone: { radius: "var(--radius-entity)" },
    states: {
      button: INTERACTION_STATES,
      link: INTERACTION_STATES,
      input: INTERACTION_STATES,
      select: INTERACTION_STATES,
      checkbox: INTERACTION_STATES,
      card: INTERACTION_STATES,
      boardCell: INTERACTION_STATES,
      toast: INTERACTION_STATES,
      dialog: INTERACTION_STATES,
      dropzone: INTERACTION_STATES,
    },
  },
} as const;

export type ContrastLevel = "normal" | "large" | "component";

function channelFromHex(value: string): number {
  const channel = Number.parseInt(value, 16);
  if (Number.isNaN(channel)) throw new Error(`Invalid color channel: ${value}`);
  return channel / 255;
}

function relativeLuminance(hex: string): number {
  const normalized = hex.trim().replace(/^#/, "");
  const expanded = normalized.length === 3
    ? normalized.split("").map((channel) => `${channel}${channel}`).join("")
    : normalized;
  if (!/^[\da-f]{6}$/i.test(expanded)) throw new Error(`Expected a hex color: ${hex}`);
  const channels = [0, 2, 4].map((offset) => channelFromHex(expanded.slice(offset, offset + 2)));
  const linear = channels.map((channel) => channel <= 0.03928
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4);
  return (0.2126 * linear[0]) + (0.7152 * linear[1]) + (0.0722 * linear[2]);
}

/** Return the WCAG 2.x contrast ratio for two opaque hex colors. */
export function contrastRatio(foreground: string, background: string): number {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

export function meetsContrast(foreground: string, background: string, level: ContrastLevel): boolean {
  return contrastRatio(foreground, background) >= (level === "normal" ? 4.5 : 3);
}

export const TACTICAL_BREAKPOINTS = { narrow: 560, tablet: 960, desktop: 1440 } as const;
export type TacticalToken = keyof typeof TACTICAL_TOKENS;
export function cssToken(token: TacticalToken): string { return TACTICAL_TOKENS[token]; }

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";
export type BadgeTone = "neutral" | "success" | "info" | "warning" | "danger";

function setLabel(element: HTMLElement, label: string): void {
  element.setAttribute("aria-label", label);
}

function focusKeyFor(prefix: string, label: string): string {
  return `${prefix}:${label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "action"}`;
}

/** Shared button primitive. Label is always a text node with a real accessible name. */
export function button(label: string, variant: ButtonVariant = "primary", iconSvg?: string, focusKey?: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = `button button-${variant}`;
  if (iconSvg) {
    const iconWrap = document.createElement("span");
    iconWrap.className = "button-icon";
    iconWrap.setAttribute("aria-hidden", "true");
    iconWrap.innerHTML = iconSvg;
    element.appendChild(iconWrap);
  }
  const text = document.createElement("span");
  text.className = "button-label";
  text.textContent = label;
  element.appendChild(text);
  setLabel(element, label);
  element.setAttribute("data-focus-key", focusKey ?? focusKeyFor("button", label));
  return element;
}

/** Shared panel primitive: titled section with caller-supplied content. */
export function panel(title: string, content: string | Node): HTMLElement {
  const section = document.createElement("section");
  section.className = "ui-panel";
  const heading = document.createElement("h2");
  heading.className = "ui-panel-title";
  heading.textContent = title;
  const body = document.createElement("div");
  body.className = "ui-panel-body";
  if (typeof content === "string") body.textContent = content;
  else body.appendChild(content);
  section.append(heading, body);
  return section;
}

/** Status badge with a text node and a tone class. Never color-only: text carries meaning. */
export function statusBadge(text: string, tone: BadgeTone = "neutral"): HTMLElement {
  const element = document.createElement("span");
  element.className = `status-badge status-${tone}`;
  element.textContent = text;
  return element;
}

/** Empty state with a title, body, and an optional primary action. */
export function emptyState(
  title: string,
  body: string,
  action?: { label: string; onClick: () => void; focusKey?: string },
): HTMLElement {
  const section = document.createElement("section");
  section.className = "empty-state";
  const heading = document.createElement("h2");
  heading.textContent = title;
  const paragraph = document.createElement("p");
  paragraph.textContent = body;
  section.append(heading, paragraph);
  if (action) {
    const actionButton = button(action.label, "primary", undefined, action.focusKey ?? focusKeyFor("empty", action.label));
    actionButton.addEventListener("click", action.onClick);
    section.appendChild(actionButton);
  }
  return section;
}

/** Inline error with role=alert and an optional retry action. */
export function inlineError(message: string, retry?: { label?: string; onRetry: () => void; focusKey?: string }): HTMLElement {
  const container = document.createElement("div");
  container.className = "inline-error";
  container.setAttribute("role", "alert");
  const text = document.createElement("p");
  text.className = "inline-error-message";
  text.textContent = message;
  container.appendChild(text);
  if (retry) {
    const label = retry.label ?? "Tentar novamente";
    const retryButton = button(label, "secondary", undefined, retry.focusKey ?? focusKeyFor("retry", label));
    retryButton.addEventListener("click", retry.onRetry);
    container.appendChild(retryButton);
  }
  return container;
}

/** Labeled meter with real min/max/now semantics for assistive tech. */
export function meter(label: string, value: number, max: number, tone: BadgeTone = "neutral"): HTMLElement {
  const clamped = Math.min(Math.max(value, 0), Math.max(max, 0));
  const wrapper = document.createElement("div");
  wrapper.className = `ui-meter meter-${tone}`;
  const labelEl = document.createElement("span");
  labelEl.className = "ui-meter-label";
  labelEl.textContent = label;
  const bar = document.createElement("div");
  bar.className = "ui-meter-bar";
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", label);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", String(max));
  bar.setAttribute("aria-valuenow", String(clamped));
  const fill = document.createElement("span");
  fill.className = "ui-meter-fill";
  fill.style.width = max > 0 ? `${(clamped / max) * 100}%` : "0%";
  bar.appendChild(fill);
  const valueEl = document.createElement("span");
  valueEl.className = "ui-meter-value";
  valueEl.textContent = `${clamped}/${max}`;
  wrapper.append(labelEl, bar, valueEl);
  return wrapper;
}
