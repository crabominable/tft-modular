/** Accessible, deduplicated feedback shared by product and gameplay surfaces. */

export type FeedbackPoliteness = "polite" | "assertive";

export function shouldAnnounce(previous: string | null, next: string): boolean {
  const message = next.trim();
  return message.length > 0 && message !== (previous ?? "").trim();
}

export function liveRegion(root: HTMLElement, politeness: FeedbackPoliteness = "polite"): HTMLElement {
  const selector = `[data-live-region="${politeness}"]`;
  const existing = root.querySelector<HTMLElement>(selector);
  if (existing) return existing;
  const region = root.ownerDocument.createElement("div");
  region.className = "sr-only live-region";
  region.setAttribute("data-live-region", politeness);
  region.setAttribute("aria-live", politeness);
  region.setAttribute("aria-atomic", "true");
  region.setAttribute("role", politeness === "assertive" ? "alert" : "status");
  root.appendChild(region);
  return region;
}

export function announce(root: HTMLElement, message: string, politeness: FeedbackPoliteness = "polite"): boolean {
  const region = liveRegion(root, politeness);
  const previous = region.getAttribute("data-last-message");
  if (!shouldAnnounce(previous, message)) return false;
  region.setAttribute("data-last-message", message.trim());
  region.textContent = message.trim();
  return true;
}

export type ToastOptions = { kind?: "info" | "success" | "error"; actionLabel?: string; onAction?: () => void };

export type DialogOptions = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  inputValue?: string;
  inputLabel?: string;
  onConfirm: (value: string) => void;
};

/** Shared modal feedback for confirmations and small edits. */
export function showDialog(root: HTMLElement, options: DialogOptions): { close: () => void } {
  const doc = root.ownerDocument;
  const dialog = doc.createElement("dialog") as HTMLDialogElement;
  dialog.className = "dialog feedback-dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const title = doc.createElement("h2");
  title.textContent = options.title;
  const titleId = `feedback-dialog-title-${Math.random().toString(36).slice(2, 8)}`;
  title.id = titleId;
  dialog.setAttribute("aria-labelledby", titleId);
  const message = doc.createElement("p");
  message.textContent = options.message;
  dialog.append(title, message);

  let input: HTMLInputElement | null = null;
  if (options.inputLabel) {
    const label = doc.createElement("label");
    label.textContent = options.inputLabel;
    input = doc.createElement("input");
    input.type = "text";
    input.value = options.inputValue ?? "";
    label.appendChild(input);
    dialog.appendChild(label);
  }
  const actions = doc.createElement("div");
  actions.className = "dialog-actions";
  const cancel = doc.createElement("button");
  cancel.type = "button";
  cancel.className = "button button-quiet";
  cancel.textContent = options.cancelLabel ?? "Cancelar";
  const confirm = doc.createElement("button");
  confirm.type = "button";
  confirm.className = "button button-primary";
  confirm.textContent = options.confirmLabel;
  actions.append(cancel, confirm);
  dialog.appendChild(actions);
  root.appendChild(dialog);

  const previousFocus = doc.activeElement as HTMLElement | null;
  const close = (): void => {
    if (typeof dialog.close === "function") dialog.close();
    dialog.remove();
    previousFocus?.focus?.({ preventScroll: true });
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  cancel.addEventListener("click", close);
  confirm.addEventListener("click", () => {
    const value = input?.value.trim() ?? "";
    close();
    options.onConfirm(value);
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusables = [input, cancel, confirm].filter(
      (element): element is HTMLInputElement | HTMLButtonElement => element !== null,
    );
    if (focusables.length < 2) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  (input ?? cancel).focus({ preventScroll: true });
  return { close };
}

/** Bounded toast queue: every item remains keyboard dismissible and announced. */
export class ToastQueue {
  private readonly region: HTMLElement;
  private readonly maxItems: number;

  constructor(root: HTMLElement, maxItems = 3) {
    this.maxItems = Math.max(1, maxItems);
    this.region = root.ownerDocument.createElement("div");
    this.region.className = "toast-region";
    this.region.style.pointerEvents = "none";
    this.region.setAttribute("aria-label", "Notificações");
    this.region.setAttribute("aria-live", "polite");
    root.appendChild(this.region);
  }

  push(message: string, options: ToastOptions = {}): void {
    const doc = this.region.ownerDocument;
    const toast = doc.createElement("div");
    toast.className = `toast toast-${options.kind ?? "info"}`;
    toast.style.pointerEvents = "none";
    toast.setAttribute("role", options.kind === "error" ? "alert" : "status");
    toast.appendChild(doc.createTextNode(message));
    if (options.actionLabel && options.onAction) {
      const action = doc.createElement("button");
      action.type = "button";
      action.className = "toast-action";
      action.style.pointerEvents = "auto";
      action.textContent = options.actionLabel;
      action.addEventListener("click", () => { options.onAction?.(); this.dismiss(toast); });
      toast.appendChild(action);
    }
    const dismiss = doc.createElement("button");
    dismiss.type = "button";
    dismiss.className = "toast-dismiss";
    dismiss.style.pointerEvents = "auto";
    dismiss.setAttribute("aria-label", "Dispensar notificação");
    dismiss.textContent = "×";
    dismiss.addEventListener("click", () => this.dismiss(toast));
    toast.appendChild(dismiss);
    this.region.appendChild(toast);
    while (this.region.children.length > this.maxItems) this.region.firstElementChild?.remove();
  }

  dismiss(toast: HTMLElement): void {
    toast.remove();
  }
}
