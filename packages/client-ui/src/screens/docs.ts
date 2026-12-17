/** Documentation portal. DOM-only, no engine imports: safe without Wasm. */
import { getDocPage, listDocPages, type DocPage } from "../content/docs.ts";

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

function routeLink(doc: Document, href: string, text: string, className: string | null): HTMLAnchorElement {
  const anchor = doc.createElement("a") as HTMLAnchorElement;
  anchor.setAttribute("href", href);
  if (!href.startsWith("#")) anchor.setAttribute("data-route", href);
  if (className) anchor.className = className;
  anchor.textContent = text;
  return anchor;
}

/** Stable, readable IDs shared by the TOC href and its section heading. */
export function docSectionId(pageSlug: string, heading: string, index: number): string {
  const readable = heading.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${pageSlug}-${readable || `section-${index + 1}`}`;
}

function renderSidebar(doc: Document, activeSlug: string): HTMLElement {
  const aside = el(doc, "aside", "docs-sidebar", null);
  aside.appendChild(el(doc, "p", "eyebrow", "GUIA DO SISTEMA"));
  const nav = el(doc, "nav", "docs-nav", null);
  nav.setAttribute("aria-label", "Documentação");
  for (const page of listDocPages()) {
    const item = routeLink(doc, `/docs/${page.slug}`, page.navLabel, page.slug === activeSlug ? "is-active" : "");
    if (page.slug === activeSlug) item.setAttribute("aria-current", "page");
    nav.appendChild(item);
  }
  const index = el(doc, "details", "docs-index", null) as HTMLDetailsElement;
  index.open = true;
  index.append(el(doc, "summary", null, "Índice da documentação"), nav);
  aside.appendChild(index);
  return aside;
}

function renderCodeExample(doc: Document, label: string, language: string, code: string): HTMLElement {
  const block = el(doc, "div", "code-example", null);
  const caption = el(doc, "p", "code-example-label", `${label} · ${language}`);
  const pre = doc.createElement("pre") as HTMLPreElement;
  const codeEl = doc.createElement("code") as HTMLElement;
  codeEl.textContent = code;
  pre.appendChild(codeEl);
  const copy = doc.createElement("button") as HTMLButtonElement;
  copy.type = "button";
  copy.className = "button button-quiet button-small";
  copy.textContent = "Copiar";
  copy.setAttribute("aria-label", `Copiar exemplo ${label}`);
  copy.addEventListener("click", () => {
    const clipboard = (navigator as Navigator & { clipboard?: { writeText(value: string): Promise<void> } }).clipboard;
    if (clipboard) {
      void clipboard.writeText(code).then(
        () => {
          copy.textContent = "Copiado";
        },
        () => {
          copy.textContent = "Copiar";
        },
      );
    }
  });
  block.append(caption, pre, copy);
  return block;
}

function renderArticle(doc: Document, page: DocPage): HTMLElement {
  const article = el(doc, "article", "docs-article", null);
  article.appendChild(el(doc, "p", "eyebrow", page.eyebrow));
  const heading = el(doc, "h1", null, null);
  heading.textContent = page.heading;
  heading.tabIndex = -1;
  article.appendChild(heading);
  article.appendChild(el(doc, "p", "docs-lede", page.lede));

  if (page.toc.length > 0) {
    const toc = el(doc, "nav", "docs-toc", null);
    toc.setAttribute("aria-label", "Nesta página");
    const list = doc.createElement("ul") as HTMLUListElement;
    for (const [index, entry] of page.toc.entries()) {
      const item = doc.createElement("li") as HTMLLIElement;
      const link = routeLink(doc, `#${docSectionId(page.slug, page.sections[index]?.heading ?? entry, index)}`, entry, null);
      item.appendChild(link);
      list.appendChild(item);
    }
    toc.appendChild(list);
    article.appendChild(toc);
  }

  for (const [index, section] of page.sections.entries()) {
    const title = el(doc, "h2", null, null);
    title.textContent = section.heading;
    title.setAttribute("id", docSectionId(page.slug, section.heading, index));
    title.tabIndex = -1;
    article.appendChild(title);
    article.appendChild(el(doc, "p", null, section.body));
  }

  for (const example of page.codeExamples) {
    article.appendChild(renderCodeExample(doc, example.label, example.language, example.code));
  }
  return article;
}

function renderNotFound(doc: Document, slug: string): HTMLElement {
  const state = el(doc, "main", "empty-state docs-not-found", null);
  state.setAttribute("id", "main-content");
  state.tabIndex = -1;
  state.appendChild(el(doc, "span", "empty-state-mark", "404"));
  state.appendChild(el(doc, "p", "eyebrow", "DOCUMENTAÇÃO"));
  const heading = el(doc, "h1", null, null);
  heading.textContent = "Página não encontrada.";
  state.appendChild(heading);
  state.appendChild(el(doc, "p", null, `O ABU não tem um guia chamado "${slug}". Volte ao índice ou ao início.`));
  const actions = el(doc, "div", "hero-actions", null);
  const back = routeLink(doc, "/docs", "Voltar para documentação", "button button-quiet");
  back.setAttribute("data-docs-back", "true");
  actions.append(back, routeLink(doc, "/", "Voltar ao início", "text-link"));
  state.appendChild(actions);
  return state;
}

/** Docs portal: sidebar, breadcrumbs, article, TOC and copyable examples. */
export function renderDocs(root: HTMLElement, slug?: string): void {
  const doc = root.ownerDocument as Document;
  const rawClasses = typeof root.className === "string" && root.className.length > 0
    ? root.className.split(/\s+/)
    : (root.classList ? Array.from(root.classList) : []);
  const preservedClasses = rawClasses.filter(
    (c) => c === "reduced-motion" || c === "high-contrast" || c.startsWith("scale-"),
  );
  root.replaceChildren();
  root.className = ["product-root", "docs-root", ...preservedClasses].join(" ");

  const page = getDocPage(slug);
  if (!page) {
    const header = el(doc, "header", "docs-header", null);
    header.appendChild(routeLink(doc, "/", "ABU", "wordmark"));
    root.append(header, renderNotFound(doc, slug ?? ""));
    return;
  }

  const header = el(doc, "header", "docs-header", null);
  header.appendChild(routeLink(doc, "/", "ABU", "wordmark"));
  const crumbs = el(doc, "nav", "docs-breadcrumb", null);
  crumbs.setAttribute("aria-label", "Caminho");
  crumbs.appendChild(routeLink(doc, "/docs", "Documentação", null));
  crumbs.appendChild(el(doc, "span", null, " / "));
  crumbs.appendChild(el(doc, "span", null, page.navLabel));
  header.appendChild(crumbs);
  header.appendChild(routeLink(doc, "/app", "Abrir client", "button button-quiet"));

  const layout = el(doc, "div", "docs-layout", null);
  layout.appendChild(renderSidebar(doc, page.slug));
  const content = el(doc, "main", "docs-content", null);
  content.setAttribute("id", "main-content");
  content.tabIndex = -1;
  content.appendChild(renderArticle(doc, page));
  const back = routeLink(doc, "/docs", "Voltar para documentação", "text-link docs-back");
  back.setAttribute("data-docs-back", "true");
  content.appendChild(back);
  layout.appendChild(content);

  root.append(header, layout);
}
