import { applySettingsToRoot, type AppSettings, type AppState } from "../app/persistence.ts";
import { button, inlineError, panel } from "../ui/primitives.ts";

export type ProfileActions = {
  onSaveDisplayName: (displayName: string) => void;
  onReset: () => void;
};

export type SettingsActions = {
  onUpdate: (settings: AppSettings) => void;
  onReset: () => void;
  onRequestReset?: () => void;
};

function group(title: string, body: HTMLElement): HTMLElement {
  const section = body.ownerDocument.createElement("section");
  section.className = "settings-group";
  const heading = body.ownerDocument.createElement("h2");
  heading.textContent = title;
  section.append(heading, body);
  return section;
}

/** Profile: display name editing plus local library stats. */
export function renderProfile(root: HTMLElement, state: AppState, actions: ProfileActions): void {
  const doc = root.ownerDocument;
  root.replaceChildren();

  const heading = doc.createElement("h2");
  heading.textContent = "Perfil";
  heading.setAttribute("tabindex", "-1");
  root.appendChild(heading);

  const avatar = doc.createElement("div");
  avatar.className = "profile-avatar profile-large";
  avatar.textContent = state.profile.displayName.slice(0, 1).toUpperCase() || "?";
  avatar.setAttribute("role", "img");
  avatar.setAttribute("aria-label", `Avatar do perfil ${state.profile.displayName}: ${state.profile.avatarSeed}`);
  root.appendChild(avatar);

  const form = doc.createElement("form");
  form.className = "profile-form";
  const label = doc.createElement("label");
  label.textContent = "Nome de exibição ";
  const input = doc.createElement("input");
  input.type = "text";
  input.name = "displayName";
  input.value = state.profile.displayName;
  input.setAttribute("aria-label", "Nome de exibição");
  input.setAttribute("data-focus-key", "profile:name");
  label.appendChild(input);
  const save = button("Salvar perfil", "primary", undefined, "profile:save");
  save.type = "submit";
  const errors = doc.createElement("div");
  form.append(label, save, errors);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const next = input.value.trim();
    errors.replaceChildren();
    if (!next) {
      errors.appendChild(inlineError("Informe um nome de perfil."));
      return;
    }
    actions.onSaveDisplayName(next);
  });
  root.appendChild(form);

  const stats = doc.createElement("p");
  stats.className = "profile-stats";
  stats.textContent = `${state.collections.length} coleções · ${state.recentMatches.length} partidas recentes`;
  root.appendChild(panel("Sua biblioteca", stats));
}

/** Settings grouped into Interface, Acessibilidade, Áudio and Dados. */
export function renderSettings(root: HTMLElement, state: AppState, actions: SettingsActions): void {
  const doc = root.ownerDocument;
  root.replaceChildren();

  const heading = doc.createElement("h2");
  heading.textContent = "Configurações";
  heading.setAttribute("tabindex", "-1");
  root.appendChild(heading);

  const emit = (next: AppSettings): void => {
    actions.onUpdate(next);
    applySettingsToRoot(next, doc.documentElement);
  };

  // Interface
  const interfaceBody = doc.createElement("div");
  const scaleLabel = doc.createElement("label");
  scaleLabel.textContent = "Tamanho da interface ";
  const scale = doc.createElement("select");
  scale.setAttribute("aria-label", "Tamanho da interface");
  scale.setAttribute("data-focus-key", "settings:scale");
  for (const value of ["compact", "comfortable", "large"] as const) {
    const option = doc.createElement("option");
    option.value = value;
    option.textContent = value === "compact" ? "Compacta" : value === "comfortable" ? "Confortável" : "Ampla";
    if (state.settings.scale === value) option.selected = true;
    scale.appendChild(option);
  }
  scale.addEventListener("change", () => emit({ ...state.settings, scale: scale.value as AppSettings["scale"] }));
  scaleLabel.appendChild(scale);
  interfaceBody.appendChild(scaleLabel);
  root.appendChild(group("Interface", interfaceBody));

  // Acessibilidade
  const a11yBody = doc.createElement("div");
  const contrastLabel = doc.createElement("label");
  const contrast = doc.createElement("input");
  contrast.type = "checkbox";
  contrast.checked = state.settings.contrast === "high";
  contrast.setAttribute("aria-label", "Alto contraste");
  contrast.addEventListener("change", () =>
    emit({ ...state.settings, contrast: contrast.checked ? "high" : "default" }),
  );
  const contrastText = doc.createElement("span");
  contrastText.textContent = "Alto contraste";
  contrastLabel.append(contrast, contrastText);
  const motionLabel = doc.createElement("label");
  const motion = doc.createElement("input");
  motion.type = "checkbox";
  motion.checked = state.settings.reducedMotion;
  motion.setAttribute("aria-label", "Reduzir movimento");
  motion.addEventListener("change", () => emit({ ...state.settings, reducedMotion: motion.checked }));
  const motionText = doc.createElement("span");
  motionText.textContent = "Reduzir movimento";
  motionLabel.append(motion, motionText);
  a11yBody.append(contrastLabel, motionLabel);
  root.appendChild(group("Acessibilidade", a11yBody));

  // Áudio
  const audioBody = doc.createElement("div");
  const audioLabel = doc.createElement("label");
  const audio = doc.createElement("input");
  audio.type = "checkbox";
  audio.checked = state.settings.audio;
  audio.setAttribute("aria-label", "Ativar áudio");
  audio.addEventListener("change", () => emit({ ...state.settings, audio: audio.checked }));
  const audioText = doc.createElement("span");
  audioText.textContent = "Ativar áudio";
  audioLabel.append(audio, audioText);
  audioBody.appendChild(audioLabel);
  root.appendChild(group("Áudio", audioBody));

  // Dados
  const dataBody = doc.createElement("div");
  const hint = doc.createElement("p");
  hint.textContent = "Apaga perfil, coleções e histórico salvos neste navegador.";
  const reset = button("Apagar dados locais", "danger", undefined, "settings:reset");
  reset.addEventListener("click", () => {
    actions.onRequestReset?.();
    if (!actions.onRequestReset) actions.onReset();
  });
  dataBody.append(hint, reset);
  root.appendChild(group("Dados", dataBody));
}
