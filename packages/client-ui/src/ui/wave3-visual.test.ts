import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const productCss = readFileSync(new URL("../styles/product.css", import.meta.url), "utf8");
const overridesCss = readFileSync(new URL("../styles/product-overrides.css", import.meta.url), "utf8");
const publicSiteCss = readFileSync(new URL("../styles/public-site.css", import.meta.url), "utf8");
const abuThemeCss = readFileSync(new URL("../styles/abu-theme.css", import.meta.url), "utf8");

test("mobile client content stays in normal flow above its dock", () => {
  assert.match(abuThemeCss, /@media \(max-width: 640px\)[\s\S]*?\.client-root \.client-body\s*\{[^}]*display:\s*block;[^}]*overflow-y:\s*auto;/);
});

test("closed lobby reproducibility details keep their controls collapsed", () => {
  assert.match(overridesCss, /\.lobby-reproducibility:not\(\[open\]\)\s*>\s*:not\(summary\)\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(overridesCss, /\.lobby-reproducibility\[open\] \.lobby-pack-identity/);
});

test("client content reserves the mobile dock and safe area", () => {
  assert.match(productCss, /--client-dock-offset/);
  assert.match(productCss, /padding-bottom:\s*calc\(var\(--client-dock-offset\) \+ env\(safe-area-inset-bottom\)\)/);
});

test("lobby emphasizes the action before progressive reproducibility details", () => {
  assert.match(overridesCss, /\.lobby-primary-action\s*\{/);
  assert.match(overridesCss, /\.lobby-reproducibility\s*\{/);
  assert.match(overridesCss, /\.lobby-reproducibility summary/);
});

test("remote match status has a compact stateful visual rail", () => {
  assert.match(productCss, /\.status-rail\s*\{/);
  assert.match(productCss, /\.status-rail\[data-status-state="synced"\]/);
  assert.match(productCss, /\.status-rail\[data-status-state="error"\]/);
});

test("remote match reserves status space and keeps shop actions readable", () => {
  assert.match(overridesCss, /\.remote-match-outlet \.game-shell\s*\{[^}]*grid-template-rows:\s*auto auto 0/);
  assert.match(overridesCss, /\.remote-match-outlet \.game-shell:has\(\.shop-dock\[data-shop-decision="combat"\]\)\s*\{[^}]*grid-template-rows:\s*auto auto 0/);
  assert.match(overridesCss, /\.remote-match-outlet \.status-rail\s*\{[^}]*grid-area:\s*utility/);
  assert.match(overridesCss, /\.remote-match-outlet \.status-rail\s*\{[^}]*min-height:\s*2\.25rem/);
  assert.match(overridesCss, /\.remote-match-outlet \.shop-controls \.btn-tft,[\s\S]*?font:\s*800 clamp/);
});

test("mobile lobby compresses the hero before the first setup decision", () => {
  assert.match(overridesCss, /\.lobby-screen \.section-intro h2\s*\{/);
  assert.match(overridesCss, /\.lobby-screen \.client-lede\s*\{/);
});

test("board decision states and the tactical action rail have explicit visual contracts", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  assert.match(gameCss, /\.phase-action-rail\s*\{/);
  assert.match(gameCss, /\.hex-cell\[data-decision-state="legal-target"\]/);
  assert.match(gameCss, /\.replay-utilities\s*\{/);
  assert.match(gameCss, /\.shop-dock\[data-shop-decision="buy"\]/);
  assert.match(gameCss, /prefers-reduced-motion: reduce/);
});

test("game reduced-motion rules do not suppress the public portal animation", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  const reducedMotion = gameCss.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)?.[1] ?? "";

  assert.match(reducedMotion, /\.product-root:not\(\.public-root\)/);
  assert.doesNotMatch(reducedMotion, /^\s*\*,/m);
});

test("match top bar gives every live decision surface an explicit grid area", () => {
  assert.match(productCss, /\.match-outlet \.top-bar\s*\{[^}]*grid-template-areas:\s*"brand stage phase economy utilities"/);
  assert.match(productCss, /\.match-outlet \.top-bar \.phase-action-rail\s*\{[^}]*grid-area:\s*phase/);
  assert.match(productCss, /\.match-outlet \.top-bar \.replay-utilities\s*\{[^}]*grid-area:\s*utilities/);
  assert.match(productCss, /\.match-outlet \.top-bar \.stage\s*\{[^}]*text-overflow:\s*clip/);
});

test("the ready state and legal target effect preserve action hierarchy without forced motion", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  assert.match(gameCss, /\.shop-dock\[data-shop-decision="ready"\] \.shop-end \.ready/);
  assert.match(gameCss, /\.hex-cell\[data-decision-state="legal-target"\] \.hex-select\s*\{\s*animation:\s*none;/);
});

test("combat history exposes compact visual markers for effect scanning", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  const combatScene = readFileSync(new URL("./combat-scene.ts", import.meta.url), "utf8");
  assert.match(gameCss, /\.combat-log-entry::before/);
  assert.match(gameCss, /\.combat-log-entry\.combat-damage::before/);
  assert.match(gameCss, /\.combat-log-entry\.combat-heal::before/);
  assert.match(gameCss, /\.combat-log-entry\.combat-shield::before/);
  assert.match(combatScene, /item\.setAttribute\("aria-label", readable\)/);
});

test("compact combat cards reserve space for live effect numbers", () => {
  assert.match(overridesCss, /@media \(max-width: 800px\)\s*\{[\s\S]*?\.remote-match-outlet \.combat-unit-card\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\) auto auto/);
  assert.match(overridesCss, /\.remote-match-outlet \.combat-unit-card\s*\{[^}]*padding-right:\s*4\.1rem/);
  assert.match(overridesCss, /\.remote-match-outlet \.combat-unit-action\s*\{[\s\S]*?grid-column:\s*1 \/ -1/);
  assert.match(overridesCss, /\.remote-match-outlet \.combat-float-number\s*\{[\s\S]*?right:\s*\.65rem/);
});

test("compact combat board reserves height for unit identity stacks", () => {
  assert.match(overridesCss, /@media \(max-width: 800px\)\s*\{[\s\S]*?\.remote-match-outlet \.hex-field\[data-game-phase="combat"\] \.hex-cell\.filled,[\s\S]*?min-height:\s*3\.5rem/);
  assert.match(overridesCss, /\.remote-match-outlet \.hex-field\[data-game-phase="combat"\] \.hex-cell\.filled \.hex-select\s*\{[\s\S]*?min-height:\s*3\.1rem/);
});

test("compact shop board gives a filled cell room for placement and selling", () => {
  assert.match(overridesCss, /\.remote-match-outlet \.hex-field\[data-game-phase="shop"\] \.hex-cell\.filled\s*\{[\s\S]*?min-height:\s*calc\(var\(--target-min, 44px\) \* 2/);
  assert.match(overridesCss, /\.remote-match-outlet \.hex-field\[data-game-phase="shop"\] \.hex-cell\.filled \.hex-select\s*\{[\s\S]*?flex:\s*0 0 var\(--target-min, 44px\)/);
  assert.match(overridesCss, /\.remote-match-outlet \.hex-field\[data-game-phase="shop"\] \.hex-cell\.filled \.unit-actions\s*\{[\s\S]*?flex:\s*0 0 var\(--target-min, 44px\)/);
});

test("compact shop cards use a contained grid instead of a clipped horizontal strip", () => {
  assert.match(overridesCss, /\.remote-match-outlet \.shop-row\s*\{[\s\S]*?display:\s*grid/);
  assert.match(overridesCss, /\.remote-match-outlet \.shop-row\s*\{[\s\S]*?grid-template-columns:\s*repeat\(auto-fit, minmax\(min\(100%, 9rem\), 1fr\)\)/);
  assert.match(overridesCss, /\.remote-match-outlet \.shop-row\s*\{[\s\S]*?overflow:\s*visible/);
});

test("docs table of contents anchors satisfy touch target floor", () => {
  assert.match(productCss, /\.docs-toc\s*\{/);
  assert.match(productCss, /\.docs-toc a\s*\{[^}]*min-height:\s*44px/);
});

test("combat phase hides sell actions and collapses inactive shop on mobile", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  assert.match(gameCss, /\.hex-field\[data-game-phase="combat"\] \.unit-actions\s*\{\s*display:\s*none/);
  assert.match(overridesCss, /\.match-outlet \.hex-field\[data-game-phase="combat"\] \.unit-actions\s*\{\s*display:\s*none/);
  assert.match(overridesCss, /\.match-outlet \.shop-dock\[data-shop-decision="combat"\] \.shop-controls/);
  assert.match(productCss, /\.match-outlet \.game-shell:has\(\.shop-dock\[data-shop-decision="combat"\]\)\s*\{[^}]*grid-template-rows:[^}]*4\.5rem/);
  assert.match(overridesCss, /\.match-outlet \.shop-dock\[data-shop-decision="combat"\]\s*\{[^}]*align-content:\s*start/);
});

test("replay utility actions preserve a full touch target without clipped labels", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  assert.match(overridesCss, /\.match-outlet \.replay-controls \.tactical-button\s*\{[^}]*min-width:\s*var\(--target-min\)/);
  assert.match(overridesCss, /\.match-outlet \.replay-controls \.tactical-button\s*\{[^}]*min-height:\s*var\(--target-min\)/);
  assert.doesNotMatch(gameCss, /\.replay-controls \.tactical-button\s*\{[^}]*min-width:\s*0/);
});

test("ordinary client empty states do not reserve a full viewport", () => {
  assert.match(overridesCss, /\.client-content \.empty-state\s*\{[^}]*min-height:\s*auto/);
});

test("landing proof decoration stays inside its section geometry", () => {
  assert.match(publicSiteCss, /\.public-root \.landing-proof::after\{[^}]*right:2%/);
  assert.match(publicSiteCss, /\.public-root \.landing-proof::after\{[^}]*width:min\(24rem,85vw\)/);
});

test("collection technical values wrap without widening the client canvas", () => {
  assert.match(overridesCss, /\.collection-technical\s*\{[^}]*min-width:\s*0/);
  assert.match(overridesCss, /\.collection-technical dd\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test("live matches use portal accents and reserve gold for economy semantics", () => {
  const gameCss = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  const matchCss = readFileSync(new URL("../styles/match-screen.css", import.meta.url), "utf8");
  const abuThemeCss = readFileSync(new URL("../styles/abu-theme.css", import.meta.url), "utf8");

  assert.match(productCss, /--accent-primary:\s*var\(--abu-portal\)/);
  assert.match(gameCss, /--button-bg:\s*var\(--accent-primary\)/);
  assert.match(gameCss, /--button-border:\s*var\(--accent-primary\)/);
  assert.match(matchCss, /--match-action:\s*var\(--accent-primary\)/);
  assert.match(gameCss, /--gold:\s*var\(--resource-gold\)/);
  assert.match(matchCss, /--match-gold:\s*var\(--resource-gold\)/);
  assert.match(gameCss, /\.eco-stat\.gold\s*\{/);
  assert.match(gameCss, /\.btn-tft\.gold-btn\s*\{/);
  assert.doesNotMatch(gameCss, /Tactical OLED system|--signal-|--oled-|--gold:\s*var\(--accent-primary|var\(--accent-(?:primary|success|info|danger),\s*#/i);
  assert.doesNotMatch(matchCss, /--match-(?:amber|jade)\s*:/);
  assert.match(abuThemeCss, /\.top-bar\s*\{[^}]*border-radius:\s*var\(--radius-panel\)/);
  assert.match(abuThemeCss, /\.shop-dock\s*\{[^}]*border-radius:\s*var\(--radius-panel\)/);
});

test("match legibility pass keeps technical labels readable and mobile rails contained", () => {
  const matchCss = readFileSync(new URL("../styles/match-screen.css", import.meta.url), "utf8");

  assert.match(matchCss, /\.phase-banner\s*\{[^}]*font-size:\s*clamp\(1\.35rem, 3vw, 2\.75rem\)/);
  assert.match(matchCss, /\.hex-cell \.unit-chip \.name,[\s\S]*?font-size:\s*\.75rem/);
  assert.match(matchCss, /@media \(max-width: 640px\)[\s\S]*?\.traits-panel,[\s\S]*?height:\s*2\.75rem/);
  assert.match(matchCss, /\.shop-controls \.btn-tft,[\s\S]*?min-width:\s*44px; min-height:\s*44px/);
  assert.match(matchCss, /\.board-stack\s*\{[^}]*max-height:\s*42rem/);
});
