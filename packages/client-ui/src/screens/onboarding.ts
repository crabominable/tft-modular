import type { AppSettings, AppState } from "../app/persistence.ts";
import { button, inlineError } from "../ui/primitives.ts";

export type OnboardingDraft = {
  displayName: string;
  collectionHash: string;
  scale: AppSettings["scale"];
  highContrast: boolean;
  reducedMotion: boolean;
};

export type OnboardingOptions = {
  state: AppState;
  collections: Array<{ modHash: string; name: string }>;
  onComplete: (draft: OnboardingDraft) => void;
};

/** Required-field validation. Completion is stored only when this returns no errors. */
export function validateOnboarding(draft: OnboardingDraft, available: Array<{ modHash: string }>): string[] {
  const errors: string[] = [];
  if (!draft.displayName.trim()) errors.push("Informe um nome de perfil.");
  if (available.length > 0 && !available.some((c) => c.modHash === draft.collectionHash)) {
    errors.push("Escolha uma coleção.");
  }
  if (draft.scale !== "compact" && draft.scale !== "comfortable" && draft.scale !== "large") {
    errors.push("Escolha um tamanho de interface.");
  }
  return errors;
}

/** First-run setup: one decision per section, `Começar` validates everything. */
export function renderOnboarding(root: HTMLElement, options: OnboardingOptions): void {
  const { state, collections, onComplete } = options;
  const doc = root.ownerDocument;
  root.replaceChildren();

  const heading = doc.createElement("h2");
  heading.textContent = "Bem-vindo";
  heading.setAttribute("tabindex", "-1");
  root.appendChild(heading);

  const form = doc.createElement("form");
  form.className = "onboarding-form";
  form.setAttribute("novalidate", "");

  const errorSlot = doc.createElement("div");
  errorSlot.className = "onboarding-errors";
  form.appendChild(errorSlot);

  // 1 — profile name
  const nameSection = doc.createElement("section");
  const nameTitle = doc.createElement("h2");
  nameTitle.textContent = "1 · Como devemos te chamar?";
  const nameInput = doc.createElement("input");
  nameInput.type = "text";
  nameInput.name = "displayName";
  nameInput.setAttribute("aria-label", "Nome de perfil");
  nameInput.value = state.profile.displayName === "Jogador" ? "" : state.profile.displayName;
  nameInput.setAttribute("data-focus-key", "onboarding:name");
  nameSection.append(nameTitle, nameInput);
  form.appendChild(nameSection);

  // 2 — collection choice
  const packSection = doc.createElement("section");
  const packTitle = doc.createElement("h2");
  packTitle.textContent = "2 · Escolha sua coleção";
  packSection.appendChild(packTitle);
  const available = collections.length > 0 ? collections : state.collections.map((c) => ({ modHash: c.modHash, name: c.name }));
  if (available.length === 0) {
    const none = doc.createElement("p");
    none.textContent = "Nenhuma coleção instalada ainda — você poderá importar uma depois.";
    packSection.appendChild(none);
  }
  for (const pack of available) {
    const label = doc.createElement("label");
    const radio = doc.createElement("input");
    radio.type = "radio";
    radio.name = "collection";
    radio.value = pack.modHash;
    radio.checked = state.selectedCollectionHash === pack.modHash;
    const text = doc.createElement("span");
    text.textContent = pack.name;
    label.append(radio, text);
    packSection.appendChild(label);
  }
  form.appendChild(packSection);

  // 3 — scale
  const scaleSection = doc.createElement("section");
  const scaleTitle = doc.createElement("h2");
  scaleTitle.textContent = "3 · Tamanho da interface";
  const scaleSelect = doc.createElement("select");
  scaleSelect.name = "scale";
  scaleSelect.setAttribute("aria-label", "Tamanho da interface");
  scaleSelect.setAttribute("data-focus-key", "onboarding:scale");
  for (const value of ["compact", "comfortable", "large"] as const) {
    const option = doc.createElement("option");
    option.value = value;
    option.textContent = value === "compact" ? "Compacta" : value === "comfortable" ? "Confortável" : "Ampla";
    if (state.settings.scale === value) option.selected = true;
    scaleSelect.appendChild(option);
  }
  scaleSection.append(scaleTitle, scaleSelect);
  form.appendChild(scaleSection);

  // 4 — high contrast
  const contrastSection = doc.createElement("section");
  const contrastTitle = doc.createElement("h2");
  contrastTitle.textContent = "4 · Contraste";
  const contrastLabel = doc.createElement("label");
  const contrastInput = doc.createElement("input");
  contrastInput.type = "checkbox";
  contrastInput.name = "highContrast";
  contrastInput.checked = state.settings.contrast === "high";
  contrastInput.setAttribute("aria-label", "Alto contraste");
  const contrastText = doc.createElement("span");
  contrastText.textContent = "Usar alto contraste";
  contrastLabel.append(contrastInput, contrastText);
  contrastSection.append(contrastTitle, contrastLabel);
  form.appendChild(contrastSection);

  // 5 — reduced motion
  const motionSection = doc.createElement("section");
  const motionTitle = doc.createElement("h2");
  motionTitle.textContent = "5 · Movimento";
  const motionLabel = doc.createElement("label");
  const motionInput = doc.createElement("input");
  motionInput.type = "checkbox";
  motionInput.name = "reducedMotion";
  motionInput.checked = state.settings.reducedMotion;
  motionInput.setAttribute("aria-label", "Reduzir movimento");
  const motionText = doc.createElement("span");
  motionText.textContent = "Reduzir movimento";
  motionLabel.append(motionInput, motionText);
  motionSection.append(motionTitle, motionLabel);
  form.appendChild(motionSection);

  const start = button("Começar", "primary", undefined, "onboarding:start");
  start.type = "submit";
  form.appendChild(start);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const checked = form.querySelector<HTMLInputElement>('input[name="collection"]:checked');
    const draft: OnboardingDraft = {
      displayName: nameInput.value.trim(),
      collectionHash: checked?.value ?? "",
      scale: (scaleSelect.value ?? "comfortable") as OnboardingDraft["scale"],
      highContrast: contrastInput.checked,
      reducedMotion: motionInput.checked,
    };
    const errors = validateOnboarding(draft, available);
    errorSlot.replaceChildren();
    if (errors.length > 0) {
      errorSlot.appendChild(inlineError(errors.join(" ")));
      return;
    }
    onComplete(draft);
  });

  root.appendChild(form);
}
