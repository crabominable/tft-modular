import type { CollectionRecord } from "../app/persistence.ts";
import type { PluginBundle } from "../types.ts";
import { button, emptyState, inlineError, statusBadge } from "../ui/primitives.ts";
import { fallbackArtVariant } from "../ui/visual.ts";
import { safeUrl } from "../ui/dom.ts";
import type { ImportStatus } from "../ui/advanced.ts";
import type { SessionCollectionMetadata } from "../app/collection-runtime.ts";

export type CommunityState = "idle" | "sharing" | "shared" | "reporting" | "reported" | "error";

/** State transitions are explicit so share/report feedback never looks like installation success. */
export function nextCommunityState(state: CommunityState, action: "share" | "report" | "submit-report" | "retry" | "fail"): CommunityState {
  if (action === "share") return "shared";
  if (action === "report") return "reporting";
  if (action === "submit-report") return state === "reporting" ? "reported" : state;
  if (action === "retry") return "idle";
  return "error";
}

export function collectionShareUrl(modHash: string): string {
  return `/app/collections/${encodeURIComponent(modHash)}`;
}

export type CollectionsActions = {
  onImportFile: (file: File) => void;
  onImportUrl: (url: string) => void;
  onOpen: (modHash: string) => void;
  onFavorite: (modHash: string) => void;
  onRetry?: () => void;
};

export type CollectionsOptions = CollectionsActions & {
  records: CollectionRecord[];
  status?: ImportStatus;
};

export type CollectionDetailActions = {
  onBack: () => void;
  onPlay: (modHash: string) => void;
  onShare?: (url: string) => void;
  onReport?: (reason: string) => void;
};

/** Case-insensitive name filter. Empty queries return the full library. */
export function filterCollections(records: CollectionRecord[], query: string): CollectionRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...records];
  return records.filter((record) => record.name.toLowerCase().includes(needle));
}

/** Immutable favorite flip. Unknown hashes return the input untouched. */
export function toggleFavorite(records: CollectionRecord[], modHash: string): CollectionRecord[] {
  if (!records.some((record) => record.modHash === modHash)) return records;
  return records.map((record) =>
    record.modHash === modHash ? { ...record, favorite: !record.favorite } : record,
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .map((word) => word[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

/**
 * PackSpine: stable cover identity for a pack. Procedural initials keep every
 * card recognizable even when the pack ships no image assets.
 */
export function PackSpine(name: string, variant?: string): HTMLElement {
  const doc = document;
  const spine = doc.createElement("div");
  spine.className = `pack-spine ${variant ?? "fallback-art"}`;
  spine.setAttribute("aria-hidden", "true");
  const mark = doc.createElement("span");
  mark.textContent = initials(name);
  spine.appendChild(mark);
  return spine;
}

function technicalDetails(doc: Document, entries: Array<[string, string]>): HTMLElement {
  const details = doc.createElement("details");
  details.className = "collection-technical";
  const summary = doc.createElement("summary");
  summary.textContent = "Dados técnicos";
  details.appendChild(summary);
  const list = doc.createElement("dl");
  for (const [term, value] of entries) {
    const name = doc.createElement("dt");
    name.textContent = term;
    const data = doc.createElement("dd");
    data.textContent = value;
    list.append(name, data);
  }
  details.appendChild(list);
  return details;
}

function renderImportPanel(host: HTMLElement, options: CollectionsOptions): void {
  const doc = host.ownerDocument;
  const panel = doc.createElement("section");
  panel.className = "collections-import";
  const title = doc.createElement("h2");
  title.textContent = "Importar coleção";
  panel.appendChild(title);

  const hint = doc.createElement("p");
  hint.textContent = "ZIP com manifest e dados JSON · até 25 MB. O sistema valida schema e hash antes de instalar.";
  panel.appendChild(hint);

  const fileRow = doc.createElement("div");
  fileRow.className = "import-row";
  const choose = button("Escolher arquivo", "primary", undefined, "collections:choose-file");
  choose.id = "choose-pack";
  const file = doc.createElement("input");
  file.type = "file";
  file.id = "pack-file";
  file.accept = ".zip,application/zip";
  file.hidden = true;
  file.setAttribute("aria-label", "Arquivo ZIP da coleção");
  choose.addEventListener("click", () => file.click());
  file.addEventListener("change", () => {
    const selected = file.files?.[0];
    if (selected) options.onImportFile(selected);
    file.value = "";
  });
  fileRow.append(choose, file);
  panel.appendChild(fileRow);

  const urlRow = doc.createElement("div");
  urlRow.className = "import-row";
  const url = doc.createElement("input");
  url.type = "url";
  url.id = "pack-url";
  url.placeholder = "https://…/minha-colecao.zip";
  url.setAttribute("aria-label", "URL da coleção");
  const load = button("Carregar URL", "secondary", undefined, "collections:load-url");
  load.id = "load-pack-url";
  const submit = (): void => {
    if (url.value.trim()) options.onImportUrl(url.value.trim());
  };
  load.addEventListener("click", submit);
  url.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });
  urlRow.append(url, load);
  panel.appendChild(urlRow);

  const phase = options.status?.phase ?? "idle";
  const message = options.status?.message ?? "";
  panel.dataset.importState = phase;
  if (phase === "loading" || phase === "validating") {
    const skeleton = doc.createElement("div");
    skeleton.className = "import-skeleton";
    skeleton.setAttribute("role", "status");
    skeleton.setAttribute("aria-live", "polite");
    const text = doc.createElement("p");
    text.textContent = message || "Validando pack…";
    skeleton.appendChild(text);
    panel.appendChild(skeleton);
  } else if (phase === "error" || phase === "incompatible" || phase === "cache-miss") {
    const error = inlineError(message || "Falha ao importar o pack.", {
      label: phase === "cache-miss" ? "Voltar à biblioteca" : "Tentar novamente",
      onRetry: () => options.onRetry?.(),
      focusKey: "collections:retry",
    });
    panel.appendChild(error);
  } else if (phase === "success") {
    const ok = doc.createElement("p");
    ok.className = "import-success";
    ok.setAttribute("role", "status");
    ok.setAttribute("aria-live", "polite");
    ok.textContent = message;
    panel.appendChild(ok);
  }
  host.appendChild(panel);
}

/** Installed pack library with search, favorites, detail navigation and safe import. */
export function renderCollections(root: HTMLElement, options: CollectionsOptions): void {
  const doc = root.ownerDocument;
  root.replaceChildren();

  const heading = doc.createElement("h2");
  heading.textContent = "Coleções";
  heading.setAttribute("tabindex", "-1");
  root.appendChild(heading);

  renderImportPanel(root, options);

  const toolbar = doc.createElement("div");
  toolbar.className = "collections-toolbar";
  const search = doc.createElement("input");
  search.type = "search";
  search.setAttribute("aria-label", "Buscar coleções");
  search.setAttribute("data-focus-key", "collections:search");
  search.placeholder = "Buscar coleções";
  toolbar.appendChild(search);
  root.appendChild(toolbar);

  const grid = doc.createElement("div");
  grid.className = "collection-grid";
  root.appendChild(grid);

  const paint = (query: string): void => {
    grid.replaceChildren();
    const visible = filterCollections(options.records, query);
    if (options.records.length === 0) {
      grid.appendChild(
        emptyState(
          "Nenhuma coleção instalada",
          "Importe um pack ZIP ou cole uma URL para começar.",
          { label: "Importar pack", onClick: () => doc.getElementById("choose-pack")?.click(), focusKey: "collections:empty-import" },
        ),
      );
      return;
    }
    if (visible.length === 0) {
      const none = doc.createElement("p");
      none.className = "collections-no-match";
      none.setAttribute("role", "status");
      none.textContent = "Nenhuma coleção encontrada para essa busca.";
      grid.appendChild(none);
      return;
    }
    for (const record of visible) {
      const card = doc.createElement("article");
      card.className = "collection-card";
      card.appendChild(PackSpine(record.name));
      const body = doc.createElement("div");
      body.className = "collection-card-body";
      const title = doc.createElement("h3");
      title.textContent = record.name;
      const meta = doc.createElement("p");
      meta.textContent = `${record.unitCount} unidades · ${record.traitCount} traços`;
      body.append(
        title,
        meta,
        statusBadge(record.favorite ? "Favorita" : "Instalada", record.favorite ? "warning" : "success"),
      );
      const actions = doc.createElement("div");
      actions.className = "collection-card-actions";
      const open = button("Abrir", "primary", undefined, `collections:open-${record.modHash}`);
      open.addEventListener("click", () => options.onOpen(record.modHash));
      const favorite = button(record.favorite ? "Desfavoritar" : "Favoritar", "quiet", undefined, `collections:fav-${record.modHash}`);
      favorite.setAttribute("aria-pressed", record.favorite ? "true" : "false");
      favorite.setAttribute("aria-label", record.favorite ? "Desfavoritar" : "Favoritar");
      favorite.addEventListener("click", () => {
        const next = favorite.getAttribute("aria-pressed") !== "true";
        favorite.setAttribute("aria-pressed", next ? "true" : "false");
        favorite.setAttribute("aria-label", next ? "Desfavoritar" : "Favoritar");
        const label = favorite.querySelector(".button-label");
        if (label) label.textContent = next ? "Desfavoritar" : "Favoritar";
        options.onFavorite(record.modHash);
      });
      actions.append(open, favorite);
      body.appendChild(actions);
      body.appendChild(
        technicalDetails(doc, [
          ["Versão", record.version],
          ["Hash", record.modHash],
          ["Origem", record.source],
        ]),
      );
      card.appendChild(body);
      grid.appendChild(card);
    }
  };

  search.addEventListener("input", () => paint(search.value));
  paint("");
}

function unitArt(doc: Document, unit: PluginBundle["units"][number]): HTMLElement {
  const resolved = safeUrl(unit.art_url);
  if (resolved) {
    const art = doc.createElement("img");
    art.className = "unit-art";
    art.setAttribute("src", resolved);
    art.setAttribute("alt", `Arte de ${unit.name}`);
    art.loading = "lazy";
    return art;
  }
  const fallback = doc.createElement("div");
  fallback.className = `unit-art fallback-art ${fallbackArtVariant(unit.id)}`;
  fallback.setAttribute("aria-hidden", "true");
  const mark = doc.createElement("span");
  mark.textContent = initials(unit.name);
  fallback.appendChild(mark);
  return fallback;
}

/** Detail view for one validated PluginBundle: cover, spine, units and metadata. */
export function renderCollectionDetail(
  root: HTMLElement,
  bundle: PluginBundle,
  actions: CollectionDetailActions,
  metadata?: SessionCollectionMetadata,
  communityState: CommunityState = "idle",
): void {
  const doc = root.ownerDocument;
  root.replaceChildren();

  const heading = doc.createElement("h2");
  heading.textContent = bundle.manifest.name;
  heading.setAttribute("tabindex", "-1");
  root.appendChild(heading);

  const back = button("Voltar para coleções", "quiet", undefined, "collection:back");
  back.addEventListener("click", actions.onBack);
  root.appendChild(back);

  const hero = doc.createElement("section");
  hero.className = "collection-detail-hero";
  hero.appendChild(PackSpine(bundle.manifest.name));
  const summary = doc.createElement("div");
  const eyebrow = doc.createElement("p");
  eyebrow.className = "eyebrow";
  eyebrow.textContent = "PACK PRONTO PARA PARTIDA";
  const counts = doc.createElement("p");
  counts.textContent = `${bundle.units.length} unidades · ${bundle.traits.length} traços`;
  const play = button("Jogar com esta coleção", "primary", undefined, "collection:play");
  play.addEventListener("click", () => actions.onPlay(bundle.modHash ?? bundle.manifest.id));
  const share = button(communityState === "shared" ? "Link pronto" : "Compartilhar coleção", "secondary", undefined, "collection:share");
  share.addEventListener("click", () => {
    const url = collectionShareUrl(bundle.modHash ?? bundle.manifest.id);
    actions.onShare?.(url);
    communityFeedback.textContent = "Link pronto para compartilhar diretamente com outra pessoa.";
    const label = share.querySelector(".button-label");
    if (label) label.textContent = "Link pronto";
  });
  summary.append(eyebrow, counts, play, share);
  hero.appendChild(summary);
  root.appendChild(hero);

  const unitsTitle = doc.createElement("h2");
  unitsTitle.textContent = "Unidades";
  root.appendChild(unitsTitle);
  const units = doc.createElement("div");
  units.className = "unit-grid";
  for (const unit of bundle.units) {
    const card = doc.createElement("article");
    card.className = "unit-card";
    card.appendChild(unitArt(doc, unit));
    const name = doc.createElement("h3");
    name.textContent = unit.name;
    const traits = doc.createElement("p");
    traits.textContent = unit.traits.join(" · ") || "Sem traços";
    card.append(name, traits);
    units.appendChild(card);
  }
  root.appendChild(units);

  const community = doc.createElement("section");
  community.className = "collection-community";
  const rights = doc.createElement("h2");
  rights.textContent = "Origem e direitos";
  const rightsCopy = doc.createElement("p");
  rightsCopy.textContent = metadata?.distribution.license
    ? `Licença: ${metadata.distribution.license}`
    : "Direitos não verificados; esta coleção permanece local e não é endossada pelo projeto.";
  const sourceCopy = doc.createElement("p");
  sourceCopy.textContent = `Origem registrada: ${metadata?.source ?? "local"} · política automática: ${metadata?.distribution.policy ?? "local-only"}`;
  community.append(rights, rightsCopy, sourceCopy);
  const communityFeedback = doc.createElement("p");
  communityFeedback.className = "collection-community-feedback";
  communityFeedback.setAttribute("role", "status");
  communityFeedback.setAttribute("aria-live", "polite");
  if (communityState === "shared") communityFeedback.textContent = "Link pronto para compartilhar diretamente com outra pessoa.";
  if (communityState === "reported") communityFeedback.textContent = "Reporte enviado para revisão local.";
  community.appendChild(communityFeedback);
  if (metadata?.distribution.owner) {
    const owner = doc.createElement("p");
    owner.textContent = `Autor declarado: ${metadata.distribution.owner}`;
    community.appendChild(owner);
  }
  if (metadata?.distribution.contact) {
    const contact = doc.createElement("p");
    contact.textContent = `Contato declarado: ${metadata.distribution.contact}`;
    community.appendChild(contact);
  }
  if (metadata?.distribution.sourceUrl) {
    const source = doc.createElement("a");
    source.href = metadata.distribution.sourceUrl;
    source.target = "_blank";
    source.rel = "noreferrer noopener";
    source.textContent = "Abrir fonte declarada";
    community.appendChild(source);
  }
  const report = doc.createElement("details");
  report.className = "collection-report";
  const reportSummary = doc.createElement("summary");
  reportSummary.textContent = "Reportar problema de direitos ou conteúdo";
  report.appendChild(reportSummary);
  const reportForm = doc.createElement("form");
  const reportInput = doc.createElement("textarea");
  reportInput.id = "collection-report-reason";
  reportInput.required = true;
  reportInput.maxLength = 500;
  reportInput.setAttribute("aria-label", "Motivo do reporte");
  const reportButton = button(communityState === "reported" ? "Reporte enviado" : "Enviar reporte", "quiet", undefined, "collection:report");
  reportButton.disabled = communityState === "reported";
  reportForm.append(reportInput, reportButton);
  reportForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const reason = reportInput.value.trim();
    if (reason) {
      actions.onReport?.(reason);
      communityFeedback.textContent = "Reporte enviado para revisão local.";
      reportButton.disabled = true;
      const label = reportButton.querySelector(".button-label");
      if (label) label.textContent = "Reporte enviado";
    }
  });
  report.appendChild(reportForm);
  community.appendChild(report);
  root.appendChild(community);

  root.appendChild(
    technicalDetails(doc, [
      ["Versão", bundle.manifest.version],
      ["API", bundle.manifest.api_version],
      ["Hash", bundle.modHash ?? "local"],
    ]),
  );
}
