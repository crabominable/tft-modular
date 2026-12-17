import assert from "node:assert/strict";
import test from "node:test";
import {
  contrastRatio,
  cssToken,
  INTERACTION_STATES,
  meetsContrast,
  TACTICAL_BREAKPOINTS,
  TACTICAL_TOKEN_LAYERS,
  TACTICAL_TOKENS,
} from "./primitives.ts";

test("exposes semantic CSS token references", () => {
  assert.equal(cssToken("action"), "var(--accent-primary)");
  assert.equal(cssToken("focus"), "var(--border-focus)");
  assert.equal(cssToken("targetMin"), "var(--target-min)");
  assert.ok(Object.values(TACTICAL_TOKENS).every((value) => value.startsWith("var(--")));
});

test("keeps breakpoints ordered", () => {
  assert.ok(TACTICAL_BREAKPOINTS.narrow < TACTICAL_BREAKPOINTS.tablet);
  assert.ok(TACTICAL_BREAKPOINTS.tablet < TACTICAL_BREAKPOINTS.desktop);
});

test("exposes primitive, semantic, and component token layers", () => {
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.color.page, "#070d1f");
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.color.action, "#78d1ff");
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.bodySize, "16px");
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.metadataSize, "14px");
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.technicalSize, "12px");
  assert.equal(TACTICAL_TOKEN_LAYERS.semantic.color.surfacePage, "var(--primitive-color-page)");
  assert.equal(TACTICAL_TOKEN_LAYERS.component.button.minHeight, "var(--target-min)");
  assert.equal(TACTICAL_TOKEN_LAYERS.semantic.duration.interaction, "var(--primitive-duration-interaction)");
});

test("keeps the approved local font policy explicit", () => {
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.fonts.loaded, true);
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.fonts.requestedBody, "Outfit");
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.fonts.requestedDisplay, "Sora");
  assert.equal(TACTICAL_TOKEN_LAYERS.primitive.type.fonts.requestedTechnical, "JetBrains Mono");
  assert.match(TACTICAL_TOKEN_LAYERS.primitive.type.fonts.body, /Outfit/);
  assert.match(TACTICAL_TOKEN_LAYERS.primitive.type.fonts.display, /Sora/);
});

test("specifies every interaction state for each shared component", () => {
  const required = new Set(INTERACTION_STATES);
  for (const [component, states] of Object.entries(TACTICAL_TOKEN_LAYERS.component.states)) {
    assert.deepEqual(new Set(states), required, `${component} is missing an interaction state`);
  }
});

test("enforces deterministic WCAG contrast thresholds", () => {
  assert.ok(contrastRatio("#f3f7ff", "#070d1f") >= 4.5);
  assert.ok(meetsContrast("#78d1ff", "#070d1f", "large"));
  assert.ok(meetsContrast("#f3f7ff", "#070d1f", "normal"));
  assert.ok(meetsContrast("#f3f7ff", "#14264a", "component"));
  assert.ok(!meetsContrast("#536070", "#14264a", "normal"));
});
