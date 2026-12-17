import { validatePluginBundle } from "@tft/plugin-loader/browser";
import type { PluginBundle } from "../types.ts";
import { button, inlineError } from "../ui/primitives.ts";

export const WORKSHOP_STEPS = ["manifest", "units", "traits", "abilities"] as const;

export type WorkshopStep = (typeof WORKSHOP_STEPS)[number];

export type WorkshopDraftUnit = {
  id: string;
  name: string;
  cost: number;
  traits: string[];
};

export type WorkshopDraftTrait = {
  id: string;
  name: string;
};

export type WorkshopDraftAbility = {
  id: string;
};

export type WorkshopDraft = {
  manifest: {
    id: string;
    name: string;
    version: string;
    api_version: string;
  };
  units: WorkshopDraftUnit[];
  traits: WorkshopDraftTrait[];
  abilities: WorkshopDraftAbility[];
};

export type WorkshopFieldErrors = Record<string, string>;

export type WorkshopActions = {
  onValidate: (draft: WorkshopDraft) => void;
  onExport: (draft: WorkshopDraft) => void;
  onInstall: (bundle: PluginBundle) => void;
  onInstallError?: (error: Error) => void;
  onStepChange?: (step: WorkshopStep) => void;
};

export type WorkshopSummary = { units: number; traits: number; abilities: number; valid: boolean };

export function blankWorkshopDraft(): WorkshopDraft {
  return {
    manifest: { id: "", name: "", version: "", api_version: "1.0.0" },
    units: [],
    traits: [],
    abilities: [],
  };
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/** Per-field validation. Every error key matches the input that caused it. */
export function validateWorkshopDraft(draft: WorkshopDraft): WorkshopFieldErrors {
  const errors: WorkshopFieldErrors = {};
  const manifest = draft.manifest;
  if (!manifest.id.trim()) errors["manifest.id"] = "Informe um identificador único para a coleção.";
  if (!manifest.name.trim()) errors["manifest.name"] = "Informe um nome para a coleção.";
  if (!VERSION_PATTERN.test(manifest.version.trim())) {
    errors["manifest.version"] = "Informe uma versão válida no formato 1.0.0.";
  }
  if (!manifest.api_version.trim()) errors["manifest.api_version"] = "Informe a versão da API do pack.";

  const seenUnits = new Set<string>();
  draft.units.forEach((unit, index) => {
    const prefix = `units[${index}]`;
    if (!unit.id.trim()) errors[`${prefix}.id`] = "Toda unidade precisa de um identificador.";
    else if (seenUnits.has(unit.id.trim())) errors[`${prefix}.id`] = "Identificador de unidade duplicado.";
    else seenUnits.add(unit.id.trim());
    if (!unit.name.trim()) errors[`${prefix}.name`] = "Toda unidade precisa de um nome.";
    if (!Number.isInteger(unit.cost) || unit.cost < 1 || unit.cost > 5) {
      errors[`${prefix}.cost`] = "Custo deve ser um inteiro entre 1 e 5.";
    }
  });

  const seenTraits = new Set<string>();
  draft.traits.forEach((trait, index) => {
    const prefix = `traits[${index}]`;
    if (!trait.id.trim()) errors[`${prefix}.id`] = "Todo traço precisa de um identificador.";
    else if (seenTraits.has(trait.id.trim())) errors[`${prefix}.id`] = "Identificador de traço duplicado.";
    else seenTraits.add(trait.id.trim());
    if (!trait.name.trim()) errors[`${prefix}.name`] = "Todo traço precisa de um nome.";
  });

  draft.abilities.forEach((ability, index) => {
    if (!ability.id.trim()) errors[`abilities[${index}].id`] = "Toda habilidade precisa de um identificador.";
  });

  return errors;
}

export function summarizeWorkshopDraft(draft: WorkshopDraft): WorkshopSummary {
  return {
    units: draft.units.length,
    traits: draft.traits.length,
    abilities: draft.abilities.length,
    valid: Object.keys(validateWorkshopDraft(draft)).length === 0,
  };
}

/** Map loader/schema diagnostics to the actual wizard field and step. */
export function workshopValidationErrors(message: string): WorkshopFieldErrors {
  const errors: WorkshopFieldErrors = {};
  const copy = message.trim();
  const api = copy.match(/IncompatibleApiVersion/i);
  if (api) {
    errors["manifest.api_version"] = copy;
    return errors;
  }
  const item = copy.match(/Invalid(Unit|Trait|Ability)(?: at index (\d+))?/i);
  if (item) {
    const step = item[1]!.toLowerCase() === "unit" ? "units" : item[1]!.toLowerCase() === "trait" ? "traits" : "abilities";
    const index = item[2] ?? "0";
    const field = /\bid\b/i.test(copy) ? "id" : /\bname\b/i.test(copy) ? "name" : "value";
    errors[`${step}[${index}].${field}`] = copy;
    return errors;
  }
  errors.validation = copy || "O pack não passou na validação.";
  return errors;
}

/**
 * Assemble a bundle from the draft and run it through the existing
 * validator. Export is refused unless the validator accepts the bundle —
 * the Workshop never bypasses schema/hash validation.
 */
export async function buildWorkshopBundle(draft: WorkshopDraft): Promise<PluginBundle> {
  const candidate = {
    manifest: { ...draft.manifest },
    units: draft.units.map((unit) => ({
      id: unit.id,
      name: unit.name,
      cost: unit.cost,
      traits: [...unit.traits],
      stats: { hp: 500, atk: 45, armor: 0, mr: 0, range: 1, attack_speed_milli: 700 },
    })),
    traits: draft.traits.map((trait) => ({
      id: trait.id,
      name: trait.name,
      breakpoints: [{ min_units: 2, modifiers: [] }],
    })),
    abilities: draft.abilities.map((ability) => ({
      id: ability.id,
      name: ability.id,
      trigger: "ON_CAST",
      targeting: { type: "SELF" },
      effects: [{ type: "DAMAGE", amount: 50 }],
    })),
  };
  const result = await validatePluginBundle(candidate);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.value as PluginBundle;
}

const STEP_LABELS: Record<WorkshopStep, string> = {
  manifest: "1 · Manifesto",
  units: "2 · Unidades",
  traits: "3 · Traços",
  abilities: "4 · Habilidades",
};

export function workshopStepGuidance(step: WorkshopStep, errors: WorkshopFieldErrors): { state: "blocked" | "ready"; message: string } {
  const label = STEP_LABELS[step].replace(/^\d+ · /, "");
  const count = Object.keys(errors).filter((key) => key.startsWith(step) || key === "validation").length;
  if (count > 0) return { state: "blocked", message: `Corrija ${count} campo${count === 1 ? "" : "s"} em ${label} para continuar.` };
  const index = WORKSHOP_STEPS.indexOf(step);
  const next = WORKSHOP_STEPS[index + 1];
  if (!next) return { state: "ready", message: "Etapa pronta para validar, exportar ou instalar." };
  return { state: "ready", message: `Etapa pronta. Próxima: ${STEP_LABELS[next].replace(/^\d+ · /, "")}.` };
}

function fieldError(doc: Document, errors: WorkshopFieldErrors, key: string, inputId: string): HTMLElement | null {
  const message = errors[key];
  if (!message) return null;
  const error = doc.createElement("p");
  error.className = "field-error";
  error.id = `${inputId}-error`;
  error.setAttribute("role", "alert");
  error.textContent = message;
  return error;
}

function textField(
  doc: Document,
  options: { label: string; key: string; value: string; errors: WorkshopFieldErrors; onInput: (value: string) => void },
): HTMLElement {
  const wrapper = doc.createElement("div");
  wrapper.className = "workshop-field";
  const label = doc.createElement("label");
  label.textContent = `${options.label} `;
  const input = doc.createElement("input");
  input.type = "text";
  input.id = `workshop-${options.key.replace(/[^a-z0-9]+/gi, "-")}`;
  input.value = options.value;
  input.setAttribute("aria-label", options.label);
  const error = fieldError(doc, options.errors, options.key, input.id);
  if (error) {
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", error.id);
  }
  input.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
    error?.remove();
    options.onInput(input.value);
  });
  label.appendChild(input);
  wrapper.append(label);
  if (error) wrapper.appendChild(error);
  return wrapper;
}

/**
 * Minimum viable pack authoring: one wizard step per schema area, inline
 * errors next to the offending field, export gated on the real validator.
 */
export function renderWorkshop(
  root: HTMLElement,
  options: { draft: WorkshopDraft; step: WorkshopStep; errors: WorkshopFieldErrors; actions: WorkshopActions },
): void {
  const { draft, step, errors, actions } = options;
  const doc = root.ownerDocument;
  root.classList.add("workshop-screen");
  root.replaceChildren();

  const heading = doc.createElement("h2");
  heading.textContent = "Workshop";
  heading.setAttribute("tabindex", "-1");
  root.appendChild(heading);

  const steps = doc.createElement("nav");
  steps.className = "workshop-steps";
  steps.setAttribute("aria-label", "Etapas do pack");
  for (const name of WORKSHOP_STEPS) {
    const jump = doc.createElement("button");
    jump.type = "button";
    jump.textContent = STEP_LABELS[name];
    if (name === step) jump.setAttribute("aria-current", "step");
    jump.addEventListener("click", () => {
      if (actions.onStepChange) actions.onStepChange(name);
      else {
        actions.onValidate(draft);
        renderWorkshop(root, { ...options, step: name });
      }
    });
    steps.appendChild(jump);
  }
  root.appendChild(steps);

  const guidanceModel = workshopStepGuidance(step, { ...validateWorkshopDraft(draft), ...errors });
  const guidance = doc.createElement("p");
  guidance.className = "workshop-guidance";
  guidance.dataset.guidanceState = guidanceModel.state;
  guidance.setAttribute("role", "status");
  guidance.setAttribute("aria-live", "polite");
  guidance.textContent = guidanceModel.message;
  root.appendChild(guidance);

  const form = doc.createElement("form");
  form.className = "workshop-form";
  form.setAttribute("novalidate", "");
  const errorKeys = Object.keys(errors).filter((key) => key.startsWith(step) || key === "validation");
  if (step === "manifest") {
    form.append(
      textField(doc, { label: "Identificador", key: "manifest.id", value: draft.manifest.id, errors, onInput: (value) => { draft.manifest.id = value; } }),
      textField(doc, { label: "Nome", key: "manifest.name", value: draft.manifest.name, errors, onInput: (value) => { draft.manifest.name = value; } }),
      textField(doc, { label: "Versão", key: "manifest.version", value: draft.manifest.version, errors, onInput: (value) => { draft.manifest.version = value; } }),
      textField(doc, { label: "Versão da API", key: "manifest.api_version", value: draft.manifest.api_version, errors, onInput: (value) => { draft.manifest.api_version = value; } }),
    );
  } else if (step === "units") {
    if (draft.units.length === 0) {
      const none = doc.createElement("p");
      none.textContent = "Nenhuma unidade ainda. Adicione a primeira abaixo.";
      form.appendChild(none);
    }
    draft.units.forEach((unit, index) => {
      const group = doc.createElement("fieldset");
      const legend = doc.createElement("legend");
      legend.textContent = `Unidade ${index + 1}`;
      group.appendChild(legend);
      group.append(
        textField(doc, { label: "Identificador", key: `units[${index}].id`, value: unit.id, errors, onInput: (value) => { unit.id = value; } }),
        textField(doc, { label: "Nome", key: `units[${index}].name`, value: unit.name, errors, onInput: (value) => { unit.name = value; } }),
        textField(doc, { label: "Custo (1–5)", key: `units[${index}].cost`, value: String(unit.cost), errors, onInput: (value) => { unit.cost = Number.parseInt(value, 10); } }),
      );
      form.appendChild(group);
    });
    const add = button("Adicionar unidade", "secondary", undefined, "workshop:add-unit");
    add.addEventListener("click", () => {
      draft.units.push({ id: "", name: "", cost: 1, traits: [] });
      renderWorkshop(root, options);
    });
    form.appendChild(add);
  } else if (step === "traits") {
    draft.traits.forEach((trait, index) => {
      const group = doc.createElement("fieldset");
      const legend = doc.createElement("legend");
      legend.textContent = `Traço ${index + 1}`;
      group.appendChild(legend);
      group.append(
        textField(doc, { label: "Identificador", key: `traits[${index}].id`, value: trait.id, errors, onInput: (value) => { trait.id = value; } }),
        textField(doc, { label: "Nome", key: `traits[${index}].name`, value: trait.name, errors, onInput: (value) => { trait.name = value; } }),
      );
      form.appendChild(group);
    });
    const add = button("Adicionar traço", "secondary", undefined, "workshop:add-trait");
    add.addEventListener("click", () => {
      draft.traits.push({ id: "", name: "" });
      renderWorkshop(root, options);
    });
    form.appendChild(add);
  } else {
    draft.abilities.forEach((ability, index) => {
      form.appendChild(
        textField(doc, { label: `Habilidade ${index + 1}`, key: `abilities[${index}].id`, value: ability.id, errors, onInput: (value) => { ability.id = value; } }),
      );
    });
    const add = button("Adicionar habilidade", "secondary", undefined, "workshop:add-ability");
    add.addEventListener("click", () => {
      draft.abilities.push({ id: "" });
      renderWorkshop(root, options);
    });
    form.appendChild(add);
  }

  if (errorKeys.length > 0) {
    const details = errorKeys.map((key) => errors[key]).filter(Boolean).join(" ");
    form.appendChild(inlineError(details || `${errorKeys.length} campo(s) precisam de ajuste nesta etapa.`));
  }

  const row = doc.createElement("div");
  row.className = "workshop-actions";
  const validate = button("Validar etapa", "secondary", undefined, "workshop:validate");
  validate.type = "submit";
  const syncErrors = validateWorkshopDraft(draft);
  const exportButton = button("Exportar pack", "primary", undefined, "workshop:export");
  exportButton.type = "button";
  exportButton.disabled = Object.keys(syncErrors).length > 0;
  exportButton.title = exportButton.disabled ? "Corrija os campos destacados para exportar." : "Exporta somente após validação.";
  exportButton.addEventListener("click", () => actions.onExport(draft));
  const installButton = button("Instalar no client", "secondary", undefined, "workshop:install");
  installButton.disabled = exportButton.disabled;
  installButton.title = installButton.disabled ? "Corrija os campos destacados para instalar." : "Valida e instala somente dados seguros.";
  installButton.addEventListener("click", () => {
    void buildWorkshopBundle(draft)
      .then((bundle) => actions.onInstall(bundle))
      .catch((error: unknown) => actions.onInstallError?.(error instanceof Error ? error : new Error(String(error))));
  });
  row.append(validate, exportButton, installButton);
  form.appendChild(row);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    actions.onValidate(draft);
  });
  root.appendChild(form);
}
