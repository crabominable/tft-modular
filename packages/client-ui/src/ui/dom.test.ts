import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isActivationKey,
  restoreFocus,
  safeUrl,
  setSafeObjectUrlAttribute,
  setSafeUrlAttribute,
  setText,
  replaceChildrenPreservingFocus,
} from "./dom.ts";
import { fallbackArtVariant } from "./visual.ts";
import { loadMatchFromFile, loadMatchFromUrl } from "./advanced.ts";
import type { PluginBundle } from "../types.ts";

const advancedBundle: PluginBundle = {
  manifest: { id: "test", name: "Teste", version: "1", api_version: "1" },
  units: [],
  traits: [],
  abilities: [],
  modHash: "hash-do-teste",
};

test("assigns hostile mod text as text instead of markup", () => {
  const element = { textContent: "" };

  setText(element, '<img src=x onerror="alert(1)">');

  assert.equal(element.textContent, '<img src=x onerror="alert(1)">');
});

test("accepts absolute HTTP(S) URLs and explicit relative asset paths", () => {
  assert.equal(safeUrl("https://example.test/icon.svg"), "https://example.test/icon.svg");
  assert.equal(safeUrl("/assets/icon.svg", "https://example.test/game/"), "https://example.test/assets/icon.svg");
  assert.equal(safeUrl("./assets/icon.svg", "https://example.test/game/"), "https://example.test/game/assets/icon.svg");
  assert.equal(safeUrl("../assets/icon.svg", "https://example.test/game/"), "https://example.test/assets/icon.svg");
});

test("rejects ambiguous, unsafe, whitespace-containing, and malformed URLs", () => {
  assert.equal(safeUrl("not-a-url", "https://example.test/"), null);
  assert.equal(safeUrl("not a url", "https://example.test/"), null);
  assert.equal(safeUrl(" https://example.test/icon.svg"), null);
  assert.equal(safeUrl("https://example.test/icon name.svg"), null);
  assert.equal(safeUrl("//example.test/icon.svg", "https://example.test/"), null);
  assert.equal(safeUrl("javascript:alert(1)"), null);
  assert.equal(safeUrl("data:image/svg+xml,<svg/onload=alert(1) />"), null);
  assert.equal(safeUrl("/%", "https://example.test/"), null);
});

test("does not assign an unsafe URL attribute", () => {
  const attrs = new Map<string, string>();
  const element = { setAttribute: (name: string, value: string) => attrs.set(name, value) };

  assert.equal(setSafeUrlAttribute(element, "src", "javascript:alert(1)"), false);
  assert.equal(attrs.has("src"), false);
  assert.equal(setSafeUrlAttribute(element, "src", "https://example.test/icon.svg"), true);
  assert.equal(attrs.get("src"), "https://example.test/icon.svg");
});

test("allows only same-origin object URLs through the resolver-specific DOM boundary", () => {
  const attrs = new Map<string, string>();
  const element = { setAttribute: (name: string, value: string) => attrs.set(name, value) };
  const base = "https://game.example.test/match";
  const objectUrl = "blob:https://game.example.test/8c1f7d0a-32b6-4f31-b3d2-a143adb5db68";

  assert.equal(setSafeObjectUrlAttribute(element, "src", objectUrl, base), true);
  assert.equal(attrs.get("src"), objectUrl);
  assert.equal(setSafeObjectUrlAttribute(element, "src", "blob:https://other.example.test/asset", base), false);
  assert.equal(setSafeObjectUrlAttribute(element, "src", "blob:null/opaque", base), false);
  assert.equal(setSafeObjectUrlAttribute(element, "src", "data:image/svg+xml,<svg/>", base), false);
  assert.equal(setSafeUrlAttribute(element, "src", objectUrl, base), false);
});

test("recognizes keyboard activation keys", () => {
  assert.equal(isActivationKey("Enter"), true);
  assert.equal(isActivationKey(" "), true);
  assert.equal(isActivationKey("Escape"), false);
});

test("restores focus to the same keyed control after a refresh", () => {
  const focused = {
    focusCount: 0,
    getAttribute: (name: string) => (name === "data-focus-key" ? "bench:42" : null),
    focus() { this.focusCount += 1; },
  };
  const root = {
    querySelectorAll: () => [focused],
  };

  restoreFocus(root, "bench:42");

  assert.equal(focused.focusCount, 1);
});

test("preserves the scroll position of a refreshed region", () => {
  const root = {
    scrollTop: 128,
    scrollLeft: 7,
    ownerDocument: { activeElement: null },
    contains: () => false,
    querySelectorAll: () => [],
    replaceChildren() {
      root.scrollTop = 0;
      root.scrollLeft = 0;
    },
  } as unknown as HTMLElement;

  replaceChildrenPreservingFocus(root, () => ({ } as DocumentFragment));

  assert.equal(root.scrollTop, 128);
  assert.equal(root.scrollLeft, 7);
});

test("generates stable fallback art variants from unit ids", () => {
  const first = fallbackArtVariant("storm_sniper");

  assert.equal(first, fallbackArtVariant("storm_sniper"));
  assert.match(first, /^art-(ember|jade|azure|violet)$/);
  assert.match(fallbackArtVariant("mist_healer"), /^art-(ember|jade|azure|violet)$/);
});

test("defines concrete fallback art and wires Tactical OLED semantics", () => {
  const css = readFileSync(new URL("../styles/game.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("./app.ts", import.meta.url), "utf8");
  const board = readFileSync(new URL("./board.ts", import.meta.url), "utf8");
  const hud = readFileSync(new URL("./hud.ts", import.meta.url), "utf8");
  const shop = readFileSync(new URL("./shop.ts", import.meta.url), "utf8");

  for (const variant of ["ember", "jade", "azure", "violet"]) {
    assert.match(css, new RegExp(`\\.fallback-art\\.art-${variant}\\s*\\{[\\s\\S]*?background:`));
  }
  for (const token of ["surface-panel", "surface-card", "button-bg", "button-border", "panel-padding", "shadow-panel", "shadow-card"]) {
    assert.match(css, new RegExp(`var\\(--${token}\\)`));
  }
  assert.match(app, /traits-panel tactical-panel/);
  assert.match(app, /foes-panel tactical-panel/);
  assert.match(app, /shop-dock tactical-panel/);
  assert.match(app, /unit_upgraded/);
  assert.match(app, /filter\(\(entry\) => entry\.type === "unit_upgraded"\)\.pop\(\)/);
  assert.match(app, /if \(!this\.prefersReducedMotion\(\)\) this\.motion\.play\(/);
  assert.match(css, /\.motion-upgrade/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?\.motion-upgrade \{ animation: none !important; \}/);
  assert.match(board, /bench-slot tactical-button/);
  assert.match(board, /unit-star/);
  assert.match(board, /starLabel/);
  assert.match(css, /\.unit-star/);
  assert.match(hud, /trait-row tactical-card/);
  assert.match(hud, /foe-card tactical-card/);
  assert.match(shop, /buy tactical-button/);
});

test("prepara a partida pela URL sem passar modHash ao motor", async () => {
  const calls: Array<{ plugin: unknown; seed: bigint | number }> = [];
  const result = await loadMatchFromUrl(
    "https://example.test/mod.zip",
    async (url) => {
      assert.equal(url, "https://example.test/mod.zip");
      return { bundle: advancedBundle, fromCache: false };
    },
    async (plugin, seed) => {
      calls.push({ plugin, seed });
      return { id: "match" };
    },
  );

  assert.deepEqual(result, { bundle: advancedBundle, fromCache: false, match: { id: "match" } });
  assert.deepEqual(calls, [{
    plugin: {
      manifest: advancedBundle.manifest,
      units: advancedBundle.units,
      traits: advancedBundle.traits,
      abilities: advancedBundle.abilities,
    },
    seed: 42n,
  }]);
});

test("não cria nem troca partida quando o carregamento da URL falha", async () => {
  let createCalls = 0;

  await assert.rejects(
    loadMatchFromUrl(
      "https://example.test/broken.zip",
      async () => { throw new Error("PackFetchFailed: indisponível"); },
      async () => { createCalls += 1; return { id: "unexpected" }; },
    ),
    /PackFetchFailed: indisponível/,
  );

  assert.equal(createCalls, 0);
});

test("preserva o fluxo de upload ao preparar o bundle local", async () => {
  const match = await loadMatchFromFile(advancedBundle, async (plugin) => ({ plugin }));

  assert.deepEqual(match.bundle, advancedBundle);
  assert.deepEqual(match.match, {
    plugin: {
      manifest: advancedBundle.manifest,
      units: advancedBundle.units,
      traits: advancedBundle.traits,
      abilities: advancedBundle.abilities,
    },
  });
});

test("a mensagem dinâmica de erro do boot não usa innerHTML", () => {
  const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  const app = readFileSync(new URL("./app.ts", import.meta.url), "utf8");

  assert.doesNotMatch(main, /\.innerHTML\s*=/);
  assert.match(main, /replaceChildren/);
  assert.doesNotMatch(app, /\.innerHTML\s*=/);
  assert.match(app, /loadBundleFromUrl/);
  assert.match(app, /adv-url-retry/);
  assert.match(app, /advancedRequest/);
});
