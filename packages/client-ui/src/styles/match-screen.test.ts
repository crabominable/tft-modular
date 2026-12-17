import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const styles = readFileSync(new URL("./match-screen.css", import.meta.url), "utf8");

test("narrow match controls keep readable text and 44px targets", () => {
  const mobile = styles.slice(styles.lastIndexOf("/* At phone widths"));
  for (const selector of [
    ".shop-controls .button-label",
    ".shop-controls .button-label::after",
    ".shop-end .btn-tft",
    ".shop-card .buy",
    ".combat-controls .tactical-button",
    ".combat-speed-label",
    ".combat-review-toggle",
    ".advanced > summary",
    ".onboarding-actions .tactical-button",
    ".traits-panel h3",
    ".foes-panel h3",
  ]) assert.ok(mobile.includes(selector), `missing mobile readability override for ${selector}`);
  assert.match(mobile, /font-size:\s*max\(\.75rem,\s*12px\)/);
  assert.match(styles, /\.shop-controls \.btn-tft[^}]*min-height:\s*44px/s);
  assert.match(styles, /\.combat-controls \.tactical-button[^}]*min-height:\s*44px/s);
  assert.match(styles, /outline:\s*3px solid var\(--border-focus\)/);
});

test("390px and 375px match layouts contain crowded controls with scrolling and wrapping", () => {
  const mobile = styles.slice(styles.lastIndexOf("/* At phone widths"));
  assert.match(styles, /\.shop-row[^}]*overflow-x:\s*auto/s);
  assert.match(mobile, /\.combat-controls[^}]*overflow-x:\s*auto/);
  assert.match(mobile, /\.shop-card \.title[^}]*white-space:\s*normal/);
  assert.match(mobile, /\.shop-card \.title[^}]*overflow-wrap:\s*anywhere/);
});
