import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  blankWorkshopDraft,
  buildWorkshopBundle,
  validateWorkshopDraft,
  summarizeWorkshopDraft,
  workshopStepGuidance,
  workshopValidationErrors,
  WORKSHOP_STEPS,
  type WorkshopDraft,
} from "./workshop.ts";

function validDraft(): WorkshopDraft {
  return {
    manifest: { id: "my-pack", name: "My Pack", version: "1.0.0", api_version: "1.0.0" },
    units: [{ id: "u1", name: "Striker", cost: 2, traits: ["t1"] }],
    traits: [{ id: "t1", name: "Swift" }],
    abilities: [{ id: "a1" }],
  };
}

test("workshop wizard covers manifest, units, traits and abilities", () => {
  assert.deepEqual([...WORKSHOP_STEPS], ["manifest", "units", "traits", "abilities"]);
  assert.deepEqual(Object.keys(validateWorkshopDraft(validDraft())), []);
});

test("manifest errors point at the offending field", () => {
  const errors = validateWorkshopDraft(blankWorkshopDraft());
  assert.match(errors["manifest.id"] ?? "", /identificador/i);
  assert.match(errors["manifest.name"] ?? "", /nome/i);
  assert.match(errors["manifest.version"] ?? "", /vers/i);
});

test("unit errors point at the offending row and field", () => {
  const draft = validDraft();
  draft.units = [{ id: "", name: "", cost: 9, traits: [] }];
  const errors = validateWorkshopDraft(draft);
  assert.ok(errors["units[0].id"]);
  assert.ok(errors["units[0].name"]);
  assert.ok(errors["units[0].cost"]);
});

test("duplicate unit ids are rejected", () => {
  const draft = validDraft();
  draft.units = [
    { id: "u1", name: "A", cost: 1, traits: [] },
    { id: "u1", name: "B", cost: 1, traits: [] },
  ];
  assert.ok(validateWorkshopDraft(draft)["units[1].id"]);
});

test("trait and ability errors point at the offending row", () => {
  const draft = validDraft();
  draft.traits = [{ id: "", name: "" }];
  draft.abilities = [{ id: "" }];
  const errors = validateWorkshopDraft(draft);
  assert.ok(errors["traits[0].id"]);
  assert.ok(errors["traits[0].name"]);
  assert.ok(errors["abilities[0].id"]);
});

test("export builds only bundles that pass the existing validator", async () => {
  const bundle = await buildWorkshopBundle(validDraft());
  assert.equal(bundle.manifest.id, "my-pack");
  assert.equal(bundle.units.length, 1);
  await assert.rejects(() => buildWorkshopBundle(blankWorkshopDraft()), /manifest|unit|trait|version/i);
});

test("workshop screen validates per step and gates export on the validator", () => {
  const source = readFileSync(new URL("./workshop.ts", import.meta.url), "utf8");
  assert.match(source, /validatePluginBundle/);
  assert.match(source, /onValidate/);
  assert.match(source, /onExport/);
  assert.match(source, /onInstall/);
  assert.match(source, /"role", "alert"/);
  assert.match(source, /aria-invalid/);
  assert.match(source, /aria-current/);
  assert.match(source, /workshop-screen/);
  assert.doesNotMatch(source, /\.innerHTML\s*=/);
});

test("workshop preview is a bounded, data-only summary", () => {
  const summary = summarizeWorkshopDraft(validDraft());
  assert.deepEqual(summary, { units: 1, traits: 1, abilities: 1, valid: true });
  const invalid = summarizeWorkshopDraft(blankWorkshopDraft());
  assert.equal(invalid.valid, false);
});

test("workshop guidance exposes the current blocker and next authoring step", () => {
  assert.deepEqual(workshopStepGuidance("manifest", { "manifest.id": "required" }), {
    state: "blocked", message: "Corrija 1 campo em Manifesto para continuar.",
  });
  assert.deepEqual(workshopStepGuidance("units", {}), {
    state: "ready", message: "Etapa pronta. Próxima: Traços.",
  });
  assert.deepEqual(workshopStepGuidance("abilities", {}), {
    state: "ready", message: "Etapa pronta para validar, exportar ou instalar.",
  });
});

test("validator feedback maps loader failures to their real workshop step", () => {
  assert.deepEqual(workshopValidationErrors("IncompatibleApiVersion: '9.0.0'"), {
    "manifest.api_version": "IncompatibleApiVersion: '9.0.0'",
  });
  assert.deepEqual(workshopValidationErrors("InvalidUnit at index 2: name is required"), {
    "units[2].name": "InvalidUnit at index 2: name is required",
  });
  assert.deepEqual(workshopValidationErrors("InvalidTrait at index 1: id is required"), {
    "traits[1].id": "InvalidTrait at index 1: id is required",
  });
});
