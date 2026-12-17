import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const board = readFileSync(new URL("./board.ts", import.meta.url), "utf8");
const hud = readFileSync(new URL("./hud.ts", import.meta.url), "utf8");
const app = readFileSync(new URL("./app.ts", import.meta.url), "utf8");
const shop = readFileSync(new URL("./shop.ts", import.meta.url), "utf8");
const product = readFileSync(new URL("../styles/product.css", import.meta.url), "utf8");
const productOverrides = readFileSync(new URL("../styles/product-overrides.css", import.meta.url), "utf8");

test("keeps replay controls visible and independently identifiable", () => {
  assert.match(product, /replay-controls > button:nth-of-type\(n \+ 2\) \{ display: inline-flex; \}/);
  assert.match(hud, /data-replay-action/);
});

test("keeps a combat scene with events visible after the shop phase", () => {
  assert.match(product, /data-combat-event-count="0"/);
  assert.match(product, /combat-scene \.combat-units,[\s\S]*combat-scene \.combat-log \{ display: grid; \}/);
});

test("renders sell in a dedicated board action row", () => {
  assert.match(board, /makeElement\(documentRef, "div", "unit-actions"\)/);
  assert.match(board, /append\(cell, select, actions\)/);
});

test("does not repeat the top-bar economy inside the shop dock", () => {
  assert.doesNotMatch(shop, /shop-gold-block/);
});

test("preserves visible labels in the mobile client navigation", () => {
  assert.match(product, /@media \(max-width: 640px\) \{ \.client-nav a span \{ display: block; \} \}/);
});

test("separates the onboarding mission label from its progress counter at compact widths", () => {
  assert.match(productOverrides, /\.match-outlet \.onboarding-panel \{[^}]*grid-template-columns: minmax\(10rem, 11rem\)/);
  assert.match(productOverrides, /\.match-outlet \.onboarding-heading \{[^}]*gap:/);
  assert.match(productOverrides, /@media \(max-width: 640px\)[\s\S]*\.match-outlet \.onboarding-host \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(productOverrides, /@media \(max-width: 640px\)[\s\S]*\.match-outlet \.onboarding-panel \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
});

test("returns the mobile match viewport to the tactical header after ready", () => {
  assert.match(app, /if \(step === "end-shop"\)[\s\S]*scrollTo\(0, 0\)/);
});

test("compact match keeps guidance in an explicit grid row", () => {
  assert.match(
    productOverrides,
    /@media \(max-width: 1100px\)[\s\S]*grid-template-areas:\s*"top"\s*"guide"\s*"arena"\s*"shop"/,
  );
  assert.match(
    productOverrides,
    /@media \(max-width: 640px\)[\s\S]*grid-template-areas:\s*"top"\s*"guide"\s*"arena"\s*"shop"/,
  );
});

test("compact shop gives offers a full-width row without clipping card copy", () => {
  assert.match(
    productOverrides,
    /@media \(max-width: 1100px\)[\s\S]*grid-template-areas:\s*"guidance guidance"\s*"controls end"\s*"row row"/,
  );
  assert.match(
    productOverrides,
    /@media \(max-width: 640px\)[\s\S]*\.product-root \.match-outlet \.shop-row\s*\{[^}]*overflow-x:\s*auto/,
  );
});

test("compact shop actions keep short visual labels and descriptive accessible names", () => {
  assert.match(shop, /accessibleLabel = label/);
  assert.match(shop, /"buyxp", "XP · 4"[^\n]*"Comprar XP por 4 de ouro"/);
  assert.match(shop, /"reroll", "Rolar · 2"[^\n]*"Renovar a loja por 2 de ouro"/);
  assert.match(shop, /"autoplace", "Auto"[^\n]*"Formação automática"/);
});
