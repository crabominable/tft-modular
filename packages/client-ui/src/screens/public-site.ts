/** Public landing page. DOM-only, no engine imports: safe without Wasm. */

import { icon, type IconName } from "../app/icons.ts";

const landingRevealObservers = new WeakMap<HTMLElement, IntersectionObserver>();

function observeLandingReveals(root: HTMLElement, doc: Document): void {
  landingRevealObservers.get(root)?.disconnect();
  landingRevealObservers.delete(root);
  const Observer = doc.defaultView?.IntersectionObserver;
  if (!Observer) return;

  const targets = root.querySelectorAll<HTMLElement>("[data-landing-reveal], [data-landing-reveal-item]");
  if (targets.length === 0) return;
  root.classList.add("landing-motion-ready");
  const observer = new Observer((entries, activeObserver) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("is-entered");
      activeObserver.unobserve(entry.target);
    }
  }, { threshold: 0.12, rootMargin: "0px 0px -7% 0px" });
  landingRevealObservers.set(root, observer);
  targets.forEach((target) => observer.observe(target));
}

function el(
  doc: Document,
  tag: string,
  className: string | null,
  text: string | null,
): HTMLElement {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

function link(
  doc: Document,
  href: string,
  text: string,
  className: string | null,
): HTMLAnchorElement {
  const anchor = doc.createElement("a") as HTMLAnchorElement;
  anchor.setAttribute("href", href);
  anchor.setAttribute("data-route", href);
  if (className) anchor.className = className;
  anchor.textContent = text;
  return anchor;
}

function iconNode(doc: Document, name: IconName, label?: string): HTMLElement {
  const wrapper = el(doc, "span", "landing-icon", null);
  wrapper.setAttribute("data-icon", name);
  wrapper.setAttribute("aria-hidden", label ? "false" : "true");
  // The icon registry is a static, internal string map; no user content enters
  // this HTML boundary. Keeping it in the shared registry prevents emoji or
  // platform-dependent glyphs from changing the visual language.
  wrapper.innerHTML = icon(name, label);
  return wrapper;
}

function metric(
  doc: Document,
  name: IconName,
  label: string,
  value: string,
  detail: string,
): HTMLElement {
  const item = el(doc, "div", "landing-metric", null);
  item.appendChild(iconNode(doc, name));
  const copy = el(doc, "span", "landing-metric-copy", null);
  copy.appendChild(el(doc, "small", null, label));
  copy.appendChild(el(doc, "strong", null, value));
  copy.appendChild(el(doc, "span", null, detail));
  item.appendChild(copy);
  return item;
}

function landingProof(doc: Document): HTMLElement {
  const section = el(doc, "section", "landing-section landing-proof", null);
  section.setAttribute("data-landing-proof", "true");
  section.setAttribute("data-landing-reveal", "true");
  section.appendChild(el(doc, "p", "eyebrow", "EXPLORE O ABU"));
  const heading = el(doc, "h2", null, "Crie. Descubra. Reviva.");
  section.appendChild(heading);
  section.appendChild(el(doc, "p", "landing-proof-lede", "De Ember Frontier ao Workshop, cada escolha abre um novo caminho."));

  const stages = el(doc, "div", "landing-proof-stages", null);
  stages.setAttribute("role", "tablist");
  stages.setAttribute("aria-label", "Etapas para explorar o ABU");
  const proofPanels = [
    "Comece com Ember Frontier: conheça seu elenco e descubra combinações próprias.",
    "Molde unidades, traços e habilidades até encontrar sua próxima grande combinação.",
    "Reviva a batalha e encontre o instante em que tudo mudou.",
  ];
  const panel = el(doc, "p", "landing-proof-panel", proofPanels[0]!);
  panel.setAttribute("id", "landing-proof-panel");
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-live", "polite");
  panel.setAttribute("tabindex", "0");
  const records = [
    { n: "01", label: "COLEÇÃO", title: "Ember Frontier", detail: "Um elenco para explorar e descobrir novas combinações.", className: "is-collection" },
    { n: "02", label: "CRIAÇÃO", title: "Workshop", detail: "Dê sua assinatura a unidades, traços e habilidades.", className: "is-shop" },
    { n: "03", label: "REPLAY", title: "Reviva a partida", detail: "Encontre os momentos que mudaram a batalha.", className: "is-replay" },
  ];
  records.forEach((record, index) => {
    const card = el(doc, "button", `landing-proof-card ${record.className}`, null);
    card.setAttribute("type", "button");
    card.setAttribute("role", "tab");
    card.setAttribute("aria-controls", "landing-proof-panel");
    card.setAttribute("aria-selected", index === 0 ? "true" : "false");
    card.setAttribute("tabindex", index === 0 ? "0" : "-1");
    card.setAttribute("data-proof-step", String(index));
    card.appendChild(el(doc, "span", "landing-proof-index", record.n));
    card.appendChild(el(doc, "span", "landing-proof-label", record.label));
    card.appendChild(el(doc, "strong", "landing-proof-title", record.title));
    card.appendChild(el(doc, "span", "landing-proof-detail", record.detail));
    card.addEventListener("click", () => {
      stages.querySelectorAll(".landing-proof-card").forEach((candidate) => {
        const selected = candidate === card;
        candidate.setAttribute("aria-selected", selected ? "true" : "false");
        candidate.setAttribute("tabindex", selected ? "0" : "-1");
      });
      panel.textContent = proofPanels[index]!;
    });
    card.addEventListener("keydown", (event) => {
      const key = event.key;
      if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(key)) return;
      event.preventDefault();
      const cards = stages.querySelectorAll<HTMLElement>(".landing-proof-card");
      const targetIndex = key === "Home"
        ? 0
        : key === "End"
          ? cards.length - 1
          : (index + (key === "ArrowRight" || key === "ArrowDown" ? 1 : -1) + cards.length) % cards.length;
      const target = cards[targetIndex];
      target?.click();
      target?.focus({ preventScroll: true });
    });
    stages.appendChild(card);
  });
  section.append(stages, panel);

  const actions = el(doc, "div", "landing-proof-actions", null);
  const play = link(doc, "/app", "Explorar o ABU", "button button-quiet");
  play.setAttribute("data-proof-link", "play");
  const replays = link(doc, "/app/replays", "Abrir replays", "text-link");
  replays.setAttribute("data-proof-link", "replays");
  actions.append(play, replays);
  section.appendChild(actions);
  return section;
}

/**
 * Landing composition: the first viewport demonstrates the actual product
 * loop, then moves from authored data to a verified match and replay. It is
 * intentionally DOM-only so the public route never boots Wasm or a server.
 * Exactly one `.button-primary` CTA per page (the hero entry point).
 */
export function renderPublicSite(root: HTMLElement): void {
  const doc = root.ownerDocument as Document;
  landingRevealObservers.get(root)?.disconnect();
  landingRevealObservers.delete(root);
  const rawClasses = typeof root.className === "string" && root.className.length > 0
    ? root.className.split(/\s+/)
    : (root.classList ? Array.from(root.classList) : []);
  const preservedClasses = rawClasses.filter(
    (c) => c === "reduced-motion" || c === "high-contrast" || c.startsWith("scale-"),
  );
  root.replaceChildren();
  root.className = ["product-root", "public-root", ...preservedClasses].join(" ");

  const header = el(doc, "header", "public-header", null);
  const wordmark = link(doc, "/", "", "wordmark");
  wordmark.setAttribute("aria-label", "ABU — Auto Battler Universe, início");
  wordmark.append(iconNode(doc, "portal"), el(doc, "span", null, "ABU"));
  const nav = el(doc, "nav", "public-nav", null);
  nav.setAttribute("aria-label", "Navegação principal");
  nav.append(link(doc, "/docs", "Guia", null), link(doc, "/app/collections", "Explore coleções", null));
  const menuToggle = doc.createElement("button");
  menuToggle.type = "button";
  menuToggle.className = "public-menu-toggle button button-quiet";
  menuToggle.append(iconNode(doc, "collections"), el(doc, "span", null, "Menu"));
  menuToggle.setAttribute("aria-expanded", "false");
  menuToggle.setAttribute("aria-controls", "public-mobile-menu");
  const menu = el(doc, "div", "public-mobile-menu", null);
  menu.setAttribute("id", "public-mobile-menu");
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-modal", "true");
  menu.setAttribute("aria-label", "Menu principal");
  menu.setAttribute("hidden", "");
  const menuClose = doc.createElement("button");
  menuClose.type = "button";
  menuClose.className = "public-menu-close button button-quiet";
  menuClose.append(iconNode(doc, "close"), el(doc, "span", null, "Fechar menu"));
  const menuNav = el(doc, "nav", "public-mobile-links", null);
  menuNav.setAttribute("aria-label", "Navegação principal");
  menuNav.append(link(doc, "/docs", "Guia", null), link(doc, "/app/collections", "Explore coleções", null), link(doc, "/app", "Jogar agora", "button button-quiet"));
  menu.append(menuClose, menuNav);
  const closeMenu = (): void => {
    menu.hidden = true;
    menuToggle.setAttribute("aria-expanded", "false");
    menuToggle.focus({ preventScroll: true });
  };
  menuToggle.addEventListener("click", () => {
    menu.hidden = false;
    menuToggle.setAttribute("aria-expanded", "true");
    menuNav.querySelector("a")?.focus({ preventScroll: true });
  });
  menuClose.addEventListener("click", closeMenu);
  menu.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = Array.from(menu.querySelectorAll<HTMLElement>("a, button"))
      .filter((item) => item.getAttribute("disabled") === null);
    const first = focusable[0];
    const last = focusable.at(-1);
    const active = doc.activeElement;
    if (!first || !last) return;
    if (event.shiftKey && (active === first || !menu.contains(active))) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && (active === last || !menu.contains(active))) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  });
  header.append(wordmark, nav, link(doc, "/app", "Jogar agora", "button button-quiet"), menuToggle, menu);

  const main = el(doc, "main", "landing-main", null);
  main.setAttribute("id", "main-content");
  main.tabIndex = -1;

  const hero = el(doc, "section", "hero-block landing-hero", null);
  hero.setAttribute("data-landing-hero", "true");
  const copy = el(doc, "div", "hero-copy", null);
  copy.appendChild(el(doc, "p", "eyebrow", "ABU · AUTO-BATTLER MODULAR"));
  const title = el(doc, "h1", null, null);
  title.append(
    el(doc, "span", "landing-title-line", "Atravesse"),
    el(doc, "span", "landing-title-line is-accent", "o portal azul."),
    el(doc, "span", "landing-title-line", "Crie seu universo."),
  );
  copy.appendChild(title);
  copy.appendChild(el(doc, "p", "hero-lede", "Atravesse novos universos, crie coleções e descubra sinergias que mudam cada batalha."));
  const actions = el(doc, "div", "hero-actions", null);
  actions.append(link(doc, "/app", "Começar a jogar", "button button-primary"), link(doc, "/docs/getting-started", "Como jogar", "text-link"));
  copy.appendChild(actions);
  const heroNotes = el(doc, "div", "landing-hero-notes", null);
  heroNotes.append(
    el(doc, "span", null, "COMECE COM EMBER FRONTIER"),
    el(doc, "span", null, "CRIE SUAS COLEÇÕES"),
    el(doc, "span", null, "REVEJA SUAS BATALHAS"),
  );
  copy.appendChild(heroNotes);

  const stage = el(doc, "div", "landing-stage hero-art", null);
  stage.setAttribute("data-portal-illustration", "true");
  stage.setAttribute("role", "img");
  stage.setAttribute("aria-label", "Observatório cósmico com portal de cristal azul e órbitas de luz");
  stage.appendChild(el(doc, "span", "landing-stage-glow", null));
  const portal = el(doc, "div", "landing-portal", null);
  portal.setAttribute("aria-hidden", "true");
  portal.append(el(doc, "span", "landing-portal-orbit orbit-a", null), el(doc, "span", "landing-portal-orbit orbit-b", null));
  const portalArtwork = doc.createElement("img");
  portalArtwork.setAttribute("src", "/assets/abu-portal-observatory-hero.webp");
  portalArtwork.setAttribute("alt", "");
  portalArtwork.setAttribute("decoding", "async");
  portalArtwork.setAttribute("fetchpriority", "high");
  portalArtwork.setAttribute("width", "1536");
  portalArtwork.setAttribute("height", "1024");
  portalArtwork.className = "landing-portal-artwork";
  portal.appendChild(portalArtwork);
  const packFloat = el(doc, "div", "landing-float-card landing-float-pack", null);
  packFloat.append(iconNode(doc, "collections"), el(doc, "span", "landing-float-copy", null));
  const packCopy = packFloat.querySelector(".landing-float-copy");
  packCopy?.append(el(doc, "small", null, "COMECE POR AQUI"), el(doc, "strong", null, "Ember Frontier"));
  const replayFloat = el(doc, "div", "landing-float-card landing-float-replay", null);
  replayFloat.append(iconNode(doc, "replay"), el(doc, "span", "landing-float-copy", null));
  const replayCopy = replayFloat.querySelector(".landing-float-copy");
  replayCopy?.append(el(doc, "small", null, "REVIVA A BATALHA"), el(doc, "strong", null, "Reveja cada jogada"));
  stage.append(portal, packFloat, replayFloat);
  hero.append(copy, stage);

  const signals = el(doc, "section", "landing-signal-bar", null);
  signals.setAttribute("aria-label", "O que você encontra no ABU");
  signals.setAttribute("data-landing-reveal", "true");
  signals.append(
    metric(doc, "collections", "ELENCO INICIAL", "3 unidades", "Ember Frontier"),
    metric(doc, "shield", "SINERGIAS", "2 traços", "Emberkin · Bulwark"),
    metric(doc, "replay", "REVIVA", "Replay", "momentos decisivos"),
  );

  const story = el(doc, "section", "landing-section landing-story product-story", null);
  story.setAttribute("data-landing-story", "true");
  story.setAttribute("data-landing-reveal", "true");
  story.appendChild(el(doc, "h2", null, "Cada escolha desperta um novo universo."));
  story.appendChild(el(doc, "p", "landing-section-lede", "Reúna sua equipe, descubra sinergias e assista à batalha ganhar vida."));
  const steps = el(doc, "div", "steps", null);
  const stepData: Array<{ n: string; icon: IconName; t: string; d: string }> = [
    { n: "01", icon: "collections", t: "Reúna sua equipe", d: "Escolha quem vai acompanhar sua jornada." },
    { n: "02", icon: "shield", t: "Desperte sinergias", d: "Descubra os traços que brilham em conjunto." },
    { n: "03", icon: "play", t: "Veja a magia acontecer", d: "Acompanhe a batalha se desenrolar." },
  ];
  for (const step of stepData) {
    const card = el(doc, "article", "step-card", null);
    card.setAttribute("data-landing-reveal-item", "true");
    card.append(iconNode(doc, step.icon), el(doc, "b", null, step.n), el(doc, "strong", null, step.t), el(doc, "span", null, step.d));
    steps.appendChild(card);
  }
  story.append(steps, link(doc, "/docs/getting-started", "Começar em cinco minutos", "text-link"));

  const gallery = el(doc, "section", "landing-section landing-collection-showcase", null);
  gallery.setAttribute("data-landing-collections", "true");
  gallery.setAttribute("data-landing-reveal", "true");
  const galleryHead = el(doc, "div", "landing-section-head", null);
  galleryHead.append(el(doc, "div", null, null), link(doc, "/app/collections", "Explorar biblioteca", "text-link"));
  const galleryKicker = galleryHead.querySelector("div");
  galleryKicker?.append(el(doc, "h2", null, "Conheça Ember Frontier."));
  gallery.append(galleryHead, el(doc, "p", "landing-section-lede", "Uma coleção inicial com três unidades e dois traços."));
  const collectionGrid = el(doc, "div", "landing-collection-grid", null);
  const emberCard = el(doc, "article", "landing-pack-card is-featured", null);
  emberCard.setAttribute("data-landing-reveal-item", "true");
  const emberArt = el(doc, "div", "landing-pack-art", null);
  emberArt.append(el(doc, "span", "landing-pack-mark", "EF"), el(doc, "span", "landing-pack-orbit orbit-a", null), el(doc, "span", "landing-pack-orbit orbit-b", null));
  emberCard.append(emberArt);
  const emberBody = el(doc, "div", "landing-pack-body", null);
  emberBody.append(el(doc, "span", "tag tag-green", "COLEÇÃO INICIAL"), el(doc, "h3", null, "Ember Frontier"), el(doc, "p", null, "Um elenco curto para experimentar as primeiras composições."));
  const emberMeta = el(doc, "div", "landing-pack-meta", null);
  emberMeta.append(el(doc, "span", null, "3 unidades · 2 traços"), el(doc, "strong", null, "ABU"));
  emberBody.append(emberMeta);
  emberCard.append(emberBody);
  const importCard = el(doc, "article", "landing-pack-card is-import", null);
  importCard.setAttribute("data-landing-reveal-item", "true");
  const importArt = el(doc, "div", "landing-pack-art", null);
  importArt.append(iconNode(doc, "shield"), el(doc, "span", "landing-pack-art-label", "DOIS TRAÇOS"));
  importCard.append(importArt);
  const importBody = el(doc, "div", "landing-pack-body", null);
  importBody.append(el(doc, "span", "tag tag-amber", "ELENCO INICIAL"), el(doc, "h3", null, "Duas origens de sinergia"), el(doc, "p", null, "Emberkin e Bulwark oferecem caminhos diferentes para montar a equipe."));
  const rosterMeta = el(doc, "div", "landing-pack-meta", null);
  rosterMeta.append(el(doc, "span", null, "Emberkin · Bulwark"), el(doc, "strong", null, "ABU"));
  importBody.appendChild(rosterMeta);
  importCard.append(importBody);
  collectionGrid.append(emberCard, importCard);
  gallery.appendChild(collectionGrid);

  const contract = el(doc, "section", "landing-section landing-contract", null);
  contract.setAttribute("data-landing-contract", "true");
  contract.setAttribute("data-landing-reveal", "true");
  const contractCopy = el(doc, "div", "landing-contract-copy", null);
  contractCopy.append(el(doc, "h2", null, "Crie uma coleção no Workshop."), el(doc, "p", "landing-section-lede", "Edite unidades, traços e habilidades no mesmo espaço."), link(doc, "/app/workshop", "Abrir Workshop", "text-link"));
  const contractTrace = el(doc, "div", "landing-contract-trace", null);
  const traceItems = [
    { icon: "collections" as IconName, label: "UNIDADES", value: "Custo, atributos e alcance" },
    { icon: "shield" as IconName, label: "TRAÇOS", value: "Condições e bônus" },
    { icon: "play" as IconName, label: "HABILIDADES", value: "Efeitos das unidades" },
  ];
  traceItems.forEach((item, index) => {
    const trace = el(doc, "div", "landing-trace-item", null);
    trace.setAttribute("data-landing-reveal-item", "true");
    trace.append(iconNode(doc, item.icon), el(doc, "small", null, item.label), el(doc, "strong", null, item.value));
    contractTrace.appendChild(trace);
    if (index < traceItems.length - 1) contractTrace.appendChild(el(doc, "span", "landing-trace-arrow", "→"));
  });
  contract.append(contractCopy, contractTrace);

  const proof = landingProof(doc);
  const finalCta = el(doc, "section", "landing-section landing-final-cta", null);
  finalCta.setAttribute("data-landing-final", "true");
  finalCta.setAttribute("data-landing-reveal", "true");
  finalCta.append(el(doc, "h2", null, "Pronto para experimentar uma partida?"), el(doc, "p", "landing-section-lede", "Ember Frontier está disponível como ponto de partida."), link(doc, "/app", "Entrar no jogo", "button button-quiet"));

  main.append(hero, signals, story, proof, gallery, contract, finalCta);

  const footer = el(doc, "footer", "public-footer", null);
  footer.append(el(doc, "span", null, "© 2026 ABU"), el(doc, "span", null, "Feito para quem quer experimentar."), link(doc, "/docs", "Documentação", null));

  root.append(header, main, footer);
  observeLandingReveals(root, doc);
}
