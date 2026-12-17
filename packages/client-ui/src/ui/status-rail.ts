export type StatusRailState = "connecting" | "synced" | "pending" | "resyncing" | "recoverable" | "terminal" | "error";

export type StatusRailInput = {
  state: StatusRailState;
  message: string;
  action?: { label: string; onAction: () => void };
};

export type StatusRailModel = {
  state: StatusRailState;
  message: string;
  actionLabel: string | null;
  live: "polite" | "assertive";
};

export function statusRailModel(input: StatusRailInput): StatusRailModel {
  return {
    state: input.state,
    message: input.message,
    actionLabel: input.action?.label ?? null,
    live: input.state === "error" || input.state === "terminal" ? "assertive" : "polite",
  };
}

export function renderStatusRail(doc: Document, input: StatusRailInput): HTMLElement {
  const model = statusRailModel(input);
  const rail = doc.createElement("p");
  rail.className = "status-rail";
  rail.dataset.statusState = model.state;
  rail.setAttribute("role", "status");
  rail.setAttribute("aria-live", model.live);
  rail.setAttribute("aria-atomic", "true");

  const message = doc.createElement("span");
  message.className = "status-rail-message";
  message.textContent = model.message;
  rail.appendChild(message);

  if (input.action) {
    const action = doc.createElement("button");
    action.type = "button";
    action.className = "button button-quiet status-rail-action";
    action.textContent = input.action.label;
    action.addEventListener("click", input.action.onAction);
    rail.appendChild(action);
  }

  return rail;
}
