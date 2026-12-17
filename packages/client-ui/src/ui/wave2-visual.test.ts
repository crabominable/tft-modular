import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const product = readFileSync(new URL("../styles/product.css", import.meta.url), "utf8");
const overrides = readFileSync(new URL("../styles/product-overrides.css", import.meta.url), "utf8");
const motion = readFileSync(new URL("../styles/motion.css", import.meta.url), "utf8");
const game = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
const persistence = readFileSync(new URL("../app/persistence.ts", import.meta.url), "utf8");
const app = readFileSync(new URL("./app.ts", import.meta.url), "utf8");

// 1. Global scroll must not be locked: landing/docs need page scroll.
test("global html/body scroll is not locked by the game layer", () => {
  assert.match(product, /html,\s*body\s*\{[^}]*overflow:\s*auto/);
  assert.doesNotMatch(game, /html,\s*\n?\s*body\s*\{[^}]*overflow:\s*hidden/);
  const globalRoot = game.match(/html,\s*\nbody\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(globalRoot, /height:\s*auto/);
});

// 2. The ABU match surface contains its viewport while public pages can scroll.
test("game shell keeps viewport containment while page scrolls", () => {
  assert.match(overrides, /\.product-root \.match-outlet \.game-shell,\s*\.product-root \.remote-match-outlet \.game-shell\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(product, /--abu-portal:\s*#78d1ff/i);
  assert.match(product, /--accent-primary:\s*var\(--abu-portal\)/);
});

// 3. Interactive targets >= 44px on mobile.
test("mobile interactive targets meet 44px minimum", () => {
  assert.match(product, /@media\s*\(max-width:\s*640px\)[\s\S]*\.button[\s\S]*min-height:\s*44px/);
  assert.match(product, /min-height:\s*44px/);
  assert.match(game, /min-height:\s*44px/);
  // No legacy sub-44px nav target may survive in the final mobile cascade.
  const navMinHeights = [...product.matchAll(/\.client-nav a\s*\{[^}]*min-height:\s*([\d.]+)(r?em|px)/g)].map((m) => ({
    value: Number(m[1]),
    unit: m[2],
  }));
  for (const t of navMinHeights) {
    const px = t.unit === "px" ? t.value : t.value * 16;
    assert.ok(px >= 44, `client-nav target ${t.value}${t.unit} below 44px`);
  }
});

test("specific match control rules cannot shrink touch targets or technical labels", () => {
  // main.ts loads product-overrides.css after product.css; validate the real
  // cascade so a later rule cannot silently undo the accessibility floor.
  const matchCascade = `${product}\n${overrides}`;
  const interactiveSelectors = [
    ".match-outlet .hex-cell.filled .unit-actions .unit-action",
    ".match-outlet .replay-controls .tactical-button",
    ".match-outlet .combat-controls .tactical-button",
    ".match-outlet .shop-controls .btn-tft",
    ".match-outlet .shop-card .buy",
    ".match-outlet .shop-end .btn-tft",
  ];

  for (const selector of interactiveSelectors) {
    const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const specificRules = [...matchCascade.matchAll(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`, "g"))].map((match) => ({
      declarations: match[1],
    }));
    assert.ok(specificRules.length > 0, `expected a specific rule for ${selector}`);

    const minHeights = specificRules.flatMap((rule) =>
      [...rule.declarations.matchAll(/min-height:\s*([\d.]+)(rem|px)/g)].map((match) =>
        match[2] === "px" ? Number(match[1]) : Number(match[1]) * 16,
      ),
    );
    assert.ok(minHeights.length > 0, `${selector} must declare its effective minimum target size`);
    assert.ok(minHeights.every((height) => height >= 44), `${selector} has a specific min-height below 44px`);

    const fontSizes = specificRules.flatMap((rule) =>
      [...rule.declarations.matchAll(/font-size:\s*([\d.]+)(rem|px)/g)].map((match) =>
        match[2] === "px" ? Number(match[1]) : Number(match[1]) * 16,
      ),
    );
    assert.ok(fontSizes.length > 0, `${selector} must declare its effective technical label size`);
    assert.ok(fontSizes.every((size) => size >= 12), `${selector} has a specific font-size below 12px`);
  }
});

test("match overrides keep one canonical mobile board sizing rule", () => {
  const valuesFor = (selector: string, property: string): number[] => {
    const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const blocks = [...overrides.matchAll(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`, "g"))];
    return blocks.flatMap((match) =>
      [...match[1].matchAll(new RegExp(`${property}:\\s*(\\d+)px`, "g"))].map((value) => Number(value[1])),
    );
  };

  assert.deepEqual(valuesFor(".match-outlet .hex-field", "min-height"), [390]);
  assert.deepEqual(valuesFor(".match-outlet .board-stack", "min-height"), [300]);
  assert.deepEqual(valuesFor(".match-outlet .board-side", "flex-basis"), [132]);
  assert.deepEqual(valuesFor(".match-outlet .board-side", "min-height"), [132]);
});

test("mobile navigation reserves safe-area space and keeps target spacing", () => {
  assert.match(product, /client-mobile-nav/);
  assert.match(product, /padding-bottom:\s*max\([^;]*env\(safe-area-inset-bottom\)/);
  assert.match(product, /\.client-mobile-nav[\s\S]*gap:\s*var\(--space-2\)/);
});

test("client shell uses one navigation surface per breakpoint", () => {
  assert.match(product, /\.client-mobile-nav\s*\{[^}]*display:\s*none/);
  assert.match(product, /@media\s*\(max-width:\s*640px\)[\s\S]*\.client-nav\s*\{[^}]*display:\s*none/);
  assert.match(product, /@media\s*\(max-width:\s*640px\)[\s\S]*\.client-mobile-nav\s*\{[^}]*display:\s*flex/);
});

test("interface scale classes change component tokens", () => {
  assert.match(product, /\.scale-compact[\s\S]*--target-min/);
  assert.match(product, /\.scale-large[\s\S]*--target-min/);
  assert.match(product, /\.scale-compact[\s\S]*--space-4/);
  assert.match(product, /\.scale-large[\s\S]*--space-4/);
  assert.match(persistence, /scale-comfortable/);
});

test("game arena does not duplicate the shell skip-link landmark", () => {
  assert.match(app, /arenaEl\.id = "match-content"/);
  assert.doesNotMatch(app, /arenaEl\.id = "main-content"/);
});

test("surface elevation, type scale, and product touch targets have semantic contracts", () => {
  assert.match(product, /--surface-elevated\s*:/);
  assert.match(product, /\.skip-link[\s\S]*background:\s*var\(--surface-elevated\)/);
  assert.match(product, /\.toast[\s\S]*background:\s*var\(--surface-elevated\)/);
  assert.match(product, /\.public-mobile-menu[\s\S]*background:\s*var\(--surface-elevated\)/);
  assert.match(product, /body[\s\S]*font-size:\s*var\(--type-body-size\)/);
  assert.match(product, /\.product-root\s+:where\(button|\.button/);
  assert.match(product, /min-height:\s*var\(--target-min\)/);
  assert.match(product, /\.match-exit\s*\{[^}]*min-width:\s*var\(--target-min\)/);
});

// 4. Boot loader / phase banner / state loops respect reduced motion.
test("boot loader and phase banner disable looping under reduced motion", () => {
  assert.match(product, /prefers-reduced-motion[\s\S]*match-boot-loader/);
  assert.match(product, /prefers-reduced-motion[\s\S]*phase-banner/);
  assert.match(product, /prefers-reduced-motion[\s\S]*boot-progress|match-pulse/);
  assert.match(game, /prefers-reduced-motion[\s\S]*unit-star/);
  assert.match(motion, /prefers-reduced-motion[\s\S]*reveal/);
});

// 5. Scroll-safe entry classes use only transform/opacity/color.
test("scroll-safe entry classes exist and animate compositor-only properties", () => {
  assert.match(motion, /\.reveal/);
  assert.match(motion, /\.reveal\.is-visible/);
  const keyframes = [...motion.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => ({ name: m[1], body: m[2] }));
  const entryFrames = keyframes.filter((k) => /reveal|enter|rise|fade/.test(k.name));
  assert.ok(entryFrames.length > 0, "expected at least one scroll-safe entry keyframe");
  for (const frame of entryFrames) {
    assert.doesNotMatch(frame.body, /\b(width|height|margin|padding|top|left|right|bottom)\s*:/);
    assert.match(frame.body, /opacity|transform/);
  }
  // Product overrides must not introduce layout-animating entries either.
  const overrideFrames = [...overrides.matchAll(/@keyframes\s+[\w-]+\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => m[1]);
  for (const body of overrideFrames) {
    assert.doesNotMatch(body, /\b(width|height|margin|padding|top|left|right|bottom)\s*:/);
  }
});

test("keeps ordinary client content inside the mobile viewport", () => {
  assert.match(overrides, /\.client-content \{[^}]*min-width: 0;[^}]*\}/);
  assert.match(overrides, /\.client-content \{[^}]*max-width: 100%;[^}]*\}/);
  assert.match(overrides, /\.lobby-screen \{[^}]*width: 100%;[^}]*min-width: 0/);
  assert.match(overrides, /\.lobby-card select,[\s\S]*\.lobby-card input \{[^}]*width: 100%;/);
});

test("mobile preference controls expose a real touch target", () => {
  assert.match(product, /\.settings-group input\[type="checkbox"\][\s\S]*?width:\s*44px[\s\S]*?height:\s*44px/);
  assert.match(product, /\.onboarding-form input\[type="radio"\][\s\S]*?width:\s*44px[\s\S]*?height:\s*44px/);
});
