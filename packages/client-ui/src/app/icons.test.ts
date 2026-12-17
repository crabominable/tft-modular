import test from "node:test";
import assert from "node:assert/strict";
import { icon, ICON_NAMES, PHOSPHOR_ICON_MAP, type IconName } from "./icons.ts";

const required: IconName[] = [
  "home",
  "play",
  "collections",
  "workshop",
  "replay",
  "profile",
  "settings",
  "import",
  "export",
  "search",
  "filter",
  "gold",
  "health",
  "shield",
  "damage",
  "heal",
  "mana",
  "check",
  "warning",
  "close",
  "arrow-right",
  "spark",
  "portal",
];

test("icon registry covers the Task 2 allowlist", () => {
  assert.deepEqual([...ICON_NAMES].sort(), [...required].sort());
});

test("icons are aria-hidden unless a label is supplied", () => {
  const hidden = icon("home");
  assert.match(hidden, /aria-hidden="true"/);
  assert.doesNotMatch(hidden, /aria-label/);
  assert.match(hidden, /<svg[^>]*viewBox="0 0 256 256"/);

  const labelled = icon("close", "Fechar");
  assert.match(labelled, /role="img"/);
  assert.match(labelled, /aria-label="Fechar"/);
  assert.doesNotMatch(labelled, /aria-hidden/);
});

test("icon markup escapes labels", () => {
  const labelled = icon("warning", 'A&B"C<D');
  assert.match(labelled, /aria-label="A&amp;B&quot;C&lt;D"/);
});

test("every generic name maps to an official Phosphor Bold asset", () => {
  assert.deepEqual(PHOSPHOR_ICON_MAP, {
    home: "house",
    play: "play",
    collections: "squares-four",
    workshop: "hammer",
    replay: "arrow-counter-clockwise",
    profile: "user-circle",
    settings: "gear-six",
    import: "download-simple",
    export: "upload-simple",
    search: "magnifying-glass",
    filter: "funnel",
    gold: "coins",
    health: "heart",
    shield: "shield",
    damage: "lightning",
    heal: "first-aid",
    mana: "drop",
    check: "check",
    warning: "warning",
    close: "x",
    "arrow-right": "arrow-right",
    spark: "sparkle",
  });
  assert.equal("portal" in PHOSPHOR_ICON_MAP, false);
});

test("generic icons use Phosphor's filled 256-unit SVG assets", () => {
  for (const name of Object.keys(PHOSPHOR_ICON_MAP) as Exclude<IconName, "portal">[]) {
    const markup = icon(name);
    assert.match(markup, /viewBox="0 0 256 256"/);
    assert.match(markup, /fill="currentColor"/);
    assert.match(markup, /<path/);
  }
});

test("portal remains the ABU custom brand mark", () => {
  assert.match(icon("portal"), /<g fill="none" stroke="currentColor"/);
});

test("legacy aliases remain available through the same HTML string API", () => {
  assert.equal(icon("collection"), icon("collections"));
  assert.equal(icon("arrow"), icon("arrow-right"));
});
