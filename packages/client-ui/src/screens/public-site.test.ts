import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DOC_PAGES, getDocPage } from "../content/docs.ts";

/* Minimal fake DOM: enough for the public renderers and the browser properties
   they rely on, including reflected HTML attributes such as `hidden`. */

type FakeEl = {
  tag: string;
  children: FakeEl[];
  text: string;
  attrs: Map<string, string>;
  listeners: Map<string, (event?: { key?: string; shiftKey?: boolean; preventDefault?: () => void }) => void>;
  ownerDocument: FakeDoc;
  className: string;
  hidden: boolean;
  textContent: string | null;
  appendChild(child: FakeEl): FakeEl;
  append(...nodes: FakeEl[]): void;
  replaceChildren(...nodes: FakeEl[]): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: () => void): void;
  focus(options?: { preventScroll?: boolean }): void;
  contains(node: FakeEl | null): boolean;
  querySelectorAll(selector: string): FakeEl[];
  querySelector(selector: string): FakeEl | null;
};

type FakeDoc = {
  root: FakeEl;
  activeElement: FakeEl | null;
  createElement(tag: string): FakeEl;
};

function makeFakeDoc(): FakeDoc {
  const doc = {} as FakeDoc;
  function makeEl(tag: string): FakeEl {
    const el = {
      tag,
      children: [],
      text: "",
      attrs: new Map<string, string>(),
      listeners: new Map<string, (event?: { key?: string; shiftKey?: boolean; preventDefault?: () => void }) => void>(),
      ownerDocument: doc,
      className: "",
      get hidden(): boolean {
        return this.attrs.has("hidden");
      },
      set hidden(value: boolean) {
        if (value) this.attrs.set("hidden", "");
        else this.attrs.delete("hidden");
      },
      get textContent(): string | null {
        if (this.children.length > 0) return this.children.map((c) => c.textContent ?? "").join("");
        return this.text;
      },
      set textContent(value: string | null) {
        this.children = [];
        this.text = value ?? "";
      },
      appendChild(child: FakeEl): FakeEl {
        this.children.push(child);
        return child;
      },
      append(...nodes: FakeEl[]): void {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes: FakeEl[]): void {
        this.children = [...nodes];
      },
      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
      },
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      },
      addEventListener(type: string, listener: () => void): void {
        this.listeners.set(type, listener as (event?: { key?: string; shiftKey?: boolean; preventDefault?: () => void }) => void);
      },
      focus(): void {
        doc.activeElement = this as unknown as FakeEl;
      },
      contains(node: FakeEl | null): boolean {
        if (!node) return false;
        if (node === this) return true;
        return this.querySelectorAll("a, button, div, nav, p, span, main, section, h1, h2").includes(node);
      },
      querySelectorAll(selector: string): FakeEl[] {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl): void => {
          for (const child of node.children) {
            if (matches(child, selector)) out.push(child);
            walk(child);
          }
        };
        walk(this as unknown as FakeEl);
        return out;
      },
      querySelector(selector: string): FakeEl | null {
        return this.querySelectorAll(selector)[0] ?? null;
      },
    } as FakeEl;
    return el;
  }
  function matches(el: FakeEl, selector: string): boolean {
    for (const part of selector.split(",").map((s) => s.trim())) {
      if (part.startsWith(".")) {
        if (el.className.split(/\s+/).includes(part.slice(1))) return true;
      } else if (part.startsWith("[")) {
        const name = part.replace(/[\[\]"'=]+.*$/, "").slice(1);
        if (el.getAttribute(name) !== null) return true;
      } else if (part.includes("[") && /^[a-z]+/i.test(part)) {
        const tag = part.slice(0, part.indexOf("["));
        if (el.tag === tag) return true;
      } else if (el.tag === part) {
        return true;
      }
    }
    return false;
  }
  doc.createElement = (tag: string): FakeEl => makeEl(tag);
  doc.root = makeEl("div");
  doc.activeElement = null;
  return doc;
}

test("docs content covers schema, assets, replays and import records", () => {
  const slugs = DOC_PAGES.map((page) => page.slug);
  for (const expected of ["mod-schema", "assets", "replays", "import"]) {
    assert.ok(slugs.includes(expected), `missing docs record: ${expected}`);
  }
  const schema = getDocPage("mod-schema");
  assert.ok(schema);
  assert.match(schema.heading, /schema|Schema/);
  assert.ok(schema.codeExamples.length > 0);
  assert.ok(schema.codeExamples[0]!.code.length > 0);
  assert.equal(getDocPage("unknown-slug-xyz"), null);
});

test("landing renders one primary CTA plus the product story sections", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const ctas = root.querySelectorAll(".button-primary");
  assert.equal(ctas.length, 1);
  const text = root.textContent ?? "";
  assert.match(text, /Crie seu universo\./);
  assert.match(text, /Como jogar|três passos|3 passos|passo/i);
  assert.match(text, /cole[cç][aã]o|Cole[cç][aã]o/i);
  assert.match(text, /Workshop|criador|Criar/i);
  assert.match(text, /replay|determin/i);
  assert.ok(root.querySelector("[data-portal-illustration]") ?? root.querySelector(".landing-portal"));
});

test("landing preserves shell motion, contrast, and scale classes", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  root.className = "reduced-motion high-contrast scale-large shell-only";

  renderPublicSite(root as unknown as HTMLElement);

  assert.equal(root.className, "product-root public-root reduced-motion high-contrast scale-large");
});

test("public navigation calls the docs route Guia on desktop and mobile", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const desktopGuide = root.querySelector(".public-nav")?.querySelector("a");
  const mobileGuide = root.querySelector(".public-mobile-links")?.querySelector("a");
  assert.equal(desktopGuide?.textContent, "Guia");
  assert.equal(desktopGuide?.getAttribute("data-route"), "/docs");
  assert.equal(mobileGuide?.textContent, "Guia");
  assert.equal(mobileGuide?.getAttribute("data-route"), "/docs");
  assert.doesNotMatch(root.textContent ?? "", /\bDocs\b/);
});

test("landing journey uses clear player-facing copy and real destinations", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const proof = root.querySelector("[data-landing-proof]") ?? root.querySelector(".landing-proof");
  assert.ok(proof, "landing proof rail missing");
  const text = proof?.textContent ?? "";
  assert.doesNotMatch(text, /Ã[\u00A0-\u00BF]|Â[\u0080-\u00BF]|�/u);
  assert.match(text, /Ember Frontier/);
  assert.match(text, /Ember Frontier|elenco/i);
  assert.match(text, /replay/i);
  assert.doesNotMatch(text, /fixture|\bhash\b|\bseed\b|\bclient\b|\bboundary\b|\bschema\b|manifest|SHA-256|reference_embers|prova local/i);
  assert.ok(proof?.querySelector(".button-quiet"));
  assert.ok(proof?.querySelector(".text-link"));
  const routes = root.querySelectorAll("a").map((anchor) => anchor.getAttribute("data-route"));
  assert.ok(routes.includes("/app"));
  assert.ok(routes.includes("/app/replays"));
});

test("landing journey exposes an accessible stepper", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const steps = root.querySelectorAll(".landing-proof-card");
  assert.equal(steps.length, 3);
  assert.equal(steps[0]?.getAttribute("role"), "tab");
  assert.equal(steps[0]?.getAttribute("aria-selected"), "true");
  assert.equal(steps[1]?.getAttribute("aria-selected"), "false");
  const panel = root.querySelector(".landing-proof-panel");
  assert.equal(panel?.getAttribute("role"), "tabpanel");
  assert.match(panel?.textContent ?? "", /Ember Frontier/i);
  steps[1]?.listeners.get("click")?.();
  assert.equal(steps[0]?.getAttribute("aria-selected"), "false");
  assert.equal(steps[1]?.getAttribute("aria-selected"), "true");
  assert.match(panel?.textContent ?? "", /Molde unidades, traços e habilidades/i);
});

test("landing presents the ABU portal instead of a tactical match preview", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  assert.ok(root.querySelector(".landing-hero"), "hero landmark missing");
  assert.ok(root.querySelector(".landing-portal"), "portal illustration missing");
  assert.equal(root.querySelector("[data-board-preview]"), null);
  assert.ok(root.querySelector(".landing-signal-bar"), "product signal bar missing");
  assert.ok(root.querySelector(".landing-collection-showcase"), "collection showcase missing");
  assert.ok(root.querySelector(".landing-final-cta"), "final conversion section missing");
  const text = root.textContent ?? "";
  assert.match(text, /crie suas coleções|crie sua coleção/i);
  assert.doesNotMatch(text, /LIVE MATCH|PRIVATE ROOM|2 PLAYERS READY/i);
  assert.match(text, /replay|Workshop/i);
  assert.doesNotMatch(text, /fixture|\bhash\b|\bseed\b|\bclient\b|\bschema\b|SHA-256/i);
});

test("portal breathing animates transform while the halo carries the ambient pulse", () => {
  const styles = readFileSync(new URL("../styles/public-site.css", import.meta.url), "utf8");
  const start = styles.indexOf("@keyframes portal-breathe");
  const end = styles.indexOf("@keyframes portal-orbit-a", start);
  assert.ok(start >= 0 && end > start, "portal breathing keyframes missing");
  const breathing = styles.slice(start, end);
  assert.match(breathing, /transform:/);
  assert.doesNotMatch(breathing, /filter\s*:/);
  assert.ok(styles.includes(".public-root .landing-stage-glow { animation: portal-halo"));
  assert.ok(styles.includes("@keyframes portal-halo"));
});

test("landing headline stacks its phrases without an empty spacer line", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const title = root.querySelector(".hero-copy")?.querySelector("h1");

  assert.ok(title, "hero headline missing");
  assert.equal(title?.querySelector("br"), null, "block title lines should not add a blank line");
});

test("landing hero uses the generated observatory artwork as a labeled image", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const stage = root.querySelector(".landing-stage");
  const artwork = stage?.querySelector("img");

  assert.ok(stage?.getAttribute("data-portal-illustration"));
  assert.equal(stage?.getAttribute("role"), "img");
  assert.match(stage?.getAttribute("aria-label") ?? "", /observat[oÃ³]rio|portal/i);
  assert.equal(artwork?.getAttribute("src"), "/assets/abu-portal-observatory-hero.webp");
  assert.equal(artwork?.getAttribute("width"), "1536");
  assert.equal(artwork?.getAttribute("height"), "1024");
  assert.ok(readFileSync(new URL("../../public/assets/abu-portal-observatory-hero.webp", import.meta.url)).byteLength > 0);
});

test("landing portal motion is defined under normal motion and suppressed under reduced motion", () => {
  const styles = readFileSync(new URL("../styles/public-site.css", import.meta.url), "utf8");
  assert.match(styles, /landing-portal-orbit[^}]*animation/);
  assert.match(styles, /landing-portal-artwork[^}]*animation/);
  assert.match(styles, /landing-stage-glow[^}]*animation/);
  assert.match(styles, /landing-float-pack[^}]*animation/);
  assert.match(styles, /@keyframes portal-halo[^}]*opacity:[^}]*transform:/);
  assert.match(styles, /animation-timeline:\s*view\(\)/);
  assert.match(styles, /landing-pack-card:hover/);
  assert.match(styles, /landing-hero-notes[\s\S]*?font-size:\s*max\(\.75rem,\s*12px\)/);
  assert.match(styles, /\.public-root \.eyebrow[\s\S]*?font-size:\s*max\(\.75rem,\s*12px\)/);
  // Reduced-motion rules now exist and cover entrance, infinite, scroll-timeline, hover motion
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(styles, /\.public-root\.reduced-motion .landing-portal-artwork[\s\S]*?animation:\s*none/);
  assert.match(styles, /\.public-root\.reduced-motion .landing-stage-glow[\s\S]*?animation:\s*none/);
  assert.match(styles, /\.public-root\.reduced-motion[\s\S]*?\.step-card:hover[\s\S]*?transform:\s*none/);
});

test("reduced motion disables transitions for public navigation and proof actions", () => {
  const styles = readFileSync(new URL("../styles/public-site.css", import.meta.url), "utf8");
  const appRule = styles.match(/\.public-root\.reduced-motion \.hero-actions \.button,[^{}]*\{\s*transition:\s*none !important;/)?.[0] ?? "";
  const osRule = styles.match(/\.public-root \.hero-actions \.button,[^{}]*\{\s*transition:\s*none !important;/)?.[0] ?? "";
  const transitionTargets = [
    ".public-mobile-links a",
    ".public-header > .button",
    ".public-menu-toggle",
    ".public-menu-close",
    ".landing-proof-actions .button",
    ".landing-proof-actions .text-link",
  ];

  for (const target of transitionTargets) {
    assert.ok(appRule.includes(`.public-root.reduced-motion ${target}`), `app reduced-motion rule should suppress ${target}`);
    assert.ok(osRule.includes(`.public-root ${target}`), `OS reduced-motion rule should suppress ${target}`);
  }
});

test("landing keeps an accessible mobile menu trigger and dialog", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const trigger = root.querySelector(".public-menu-toggle");
  const menu = root.querySelector(".public-mobile-menu");
  assert.ok(trigger, "mobile menu trigger missing");
  assert.equal(trigger?.getAttribute("aria-expanded"), "false");
  assert.equal(trigger?.getAttribute("aria-controls"), "public-mobile-menu");
  assert.ok(menu, "mobile menu dialog missing");
  assert.equal(menu?.getAttribute("id"), "public-mobile-menu");
  assert.equal(menu?.getAttribute("aria-modal"), "true");
});

test("landing mobile menu traps keyboard focus and returns it to the trigger", async () => {
  const { renderPublicSite } = await import("./public-site.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderPublicSite(root as unknown as HTMLElement);
  const trigger = root.querySelector(".public-menu-toggle")!;
  const menu = root.querySelector(".public-mobile-menu")!;
  const close = root.querySelector(".public-menu-close")!;
  const firstMenuItem = menu.querySelector("a")!;
  const lastMenuItem = menu.querySelectorAll("a").at(-1)!;
  trigger.listeners.get("click")?.();
  assert.equal(menu.getAttribute("hidden"), null);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(doc.activeElement, firstMenuItem, "opening the menu should focus its first navigation item");

  let prevented = false;
  close.focus();
  menu.listeners.get("keydown")?.({ key: "Tab", shiftKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, lastMenuItem, "Shift+Tab from the first dialog control should wrap to the last");

  prevented = false;
  menu.listeners.get("keydown")?.({ key: "Tab", preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, close, "Tab from the last dialog control should wrap to the first");

  menu.listeners.get("keydown")?.({ key: "Escape", preventDefault: () => { prevented = true; } });
  assert.equal(menu.getAttribute("hidden"), "");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(doc.activeElement, trigger, "closing the menu should return focus to its trigger");
});

test("docs renders navigation, article with code example and back link", async () => {
  const { renderDocs } = await import("./docs.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderDocs(root as unknown as HTMLElement, "mod-schema");
  const nav = root.querySelector("nav") ?? root.querySelector(".docs-nav");
  assert.ok(nav, "docs navigation missing");
  assert.ok((root.textContent ?? "").length > 0);
  assert.ok(root.querySelector("h1"), "docs article heading missing");
  assert.ok(root.querySelector("pre") ?? root.querySelector(".code-example"), "docs code example missing");
  const back = root.querySelector("[data-docs-back]") ?? root.querySelector(".docs-back");
  assert.ok(back, "docs back link missing");
});

test("docs exposes a collapsible index without removing the back link", async () => {
  const { renderDocs } = await import("./docs.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderDocs(root as unknown as HTMLElement, "mod-schema");
  assert.ok(root.querySelector(".docs-index"), "mobile docs index missing");
  assert.ok(root.querySelector("summary"), "docs index summary missing");
  assert.ok(root.querySelector(".docs-back"), "docs back link missing");
});

test("docs TOC entries point at real section IDs", () => {
  const source = readFileSync(new URL("./docs.ts", import.meta.url), "utf8");
  assert.match(source, /#\$\{/);
  assert.match(source, /title\.id|sectionId|docSectionId/);
  assert.match(source, /setAttribute\("id"/);
});

test("unknown docs slugs render a branded not-found state", async () => {
  const { renderDocs } = await import("./docs.ts");
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  renderDocs(root as unknown as HTMLElement, "no-such-page");
  assert.match(root.textContent ?? "", /404|n[aã]o encontramos|not found/i);
  assert.match(root.textContent ?? "", /ABU/);
});

test("public entry modules never initialize Wasm", () => {
  const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  const publicSite = readFileSync(new URL("./public-site.ts", import.meta.url), "utf8");
  const docsScreen = readFileSync(new URL("./docs.ts", import.meta.url), "utf8");
  const docsContent = readFileSync(new URL("../content/docs.ts", import.meta.url), "utf8");
  // Static engine imports would drag Wasm into the public boot path;
  // engine modules load only through dynamic import() on match routes.
  assert.doesNotMatch(
    main,
    /^import\s[^;]*from\s+"\.\/(bridge|bundle|replay|modLoad|ui\/app|app\/shell)\.ts";/m,
    "main.ts must not statically import engine/shell modules",
  );
  assert.match(main, /await import\("\.\/bridge\.ts"\)/);
  for (const [name, source] of [
    ["public-site.ts", publicSite],
    ["docs.ts", docsScreen],
    ["content/docs.ts", docsContent],
  ] as const) {
    assert.doesNotMatch(source, /wasm-pkg|bridge|createMatch|WasmMatch/, `${name} must not touch Wasm`);
  }
  assert.match(main, /renderPublicSite/);
  assert.match(main, /renderDocs/);
});

test("landing styles use the external CSP-compatible style pipeline", () => {
  const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  const index = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const publicSite = readFileSync(new URL("./public-site.ts", import.meta.url), "utf8");
  const publicCss = readFileSync(new URL("../styles/public-site.css", import.meta.url), "utf8");

  assert.doesNotMatch(publicSite, /createElement\("style"\)|style\.textContent|data-public-site/);
  assert.match(publicCss, /\.public-root #screen-outlet/);
  assert.match(publicCss, /\.landing-portal-artwork/);
  assert.doesNotMatch(publicCss, /\.board-preview|\.landing-board/);
  assert.match(main, /import ["']\.\/styles\/public-site\.css["'];/);
  assert.match(main, /import ["']\.\/styles\/product-overrides\.css["'];/);
  assert.doesNotMatch(index, /<link rel="stylesheet" href="\/src\/styles\//);
});

test("public identity uses ABU portal assets", () => {
  const index = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const favicon = readFileSync(new URL("../../public/favicon.svg", import.meta.url), "utf8");
  const ogImage = readFileSync(new URL("../../public/og-image.svg", import.meta.url), "utf8");

  for (const source of [index, favicon, ogImage]) {
    assert.doesNotMatch(source, /Shinobi Leaf|SHINOBI LEAF|Naruto Shinobi/);
    assert.match(source, /ABU|Auto Battler Universe/i);
  }
});
