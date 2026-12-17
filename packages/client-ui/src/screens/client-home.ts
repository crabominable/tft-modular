import type { AppState } from "../app/persistence.ts";
import { button, panel, statusBadge } from "../ui/primitives.ts";

export type ClientHomeActions = {
  onChooseCollection: () => void;
  onCreateCollection: () => void;
  onContinueMatch: (matchId: string) => void;
  onOpenReplays: () => void;
};

function selectedCollection(state: AppState) {
  return state.collections.find((c) => c.modHash === state.selectedCollectionHash) ?? state.collections[0] ?? null;
}

/** Keep persisted replay enums inside the UI boundary. */
export function replayResultLabel(result: string): string {
  switch (result) {
    case "victory": return "Vitória";
    case "defeat": return "Derrota";
    case "draw": return "Empate";
    case "unfinished": return "Em andamento";
    default: return "Resultado indisponível";
  }
}

/** The client entry uses the same portal image and visual language as the public site. */
export function renderClientHome(root: HTMLElement, state: AppState, actions: ClientHomeActions): void {
  const doc = root.ownerDocument;
  root.replaceChildren();
  root.classList.add("abu-home");

  const recent = state.recentMatches[0] ?? null;
  const collection = selectedCollection(state);
  const hero = doc.createElement("section");
  hero.className = "abu-home-hero";
  const copy = doc.createElement("div");
  copy.className = "abu-home-copy";
  const kicker = doc.createElement("p");
  kicker.className = "abu-home-kicker";
  kicker.textContent = "AUTO BATTLER UNIVERSE / SEU PRÓXIMO UNIVERSO";
  const heading = doc.createElement("h2");
  heading.textContent = recent ? "Sua jornada continua aqui." : "Abra o portal para sua próxima partida.";
  heading.setAttribute("tabindex", "-1");
  const lede = doc.createElement("p");
  lede.className = "abu-home-lede";
  lede.textContent = recent
    ? "Sua partida está pronta para continuar. Volte ao campo e explore novas combinações."
    : "Escolha uma coleção, descubra novas combinações e construa seu próprio universo.";
  const actionsRow = doc.createElement("div");
  actionsRow.className = "abu-home-actions";
  const primary = button(recent ? "Continuar partida" : "Escolher coleção", "primary", undefined, recent ? "home:continue" : "home:choose");
  primary.addEventListener("click", recent ? () => actions.onContinueMatch(recent.id) : actions.onChooseCollection);
  const secondary = button("Criar coleção", "secondary", undefined, "home:create");
  secondary.addEventListener("click", actions.onCreateCollection);
  actionsRow.append(primary, secondary);
  copy.append(kicker, heading, lede, actionsRow);

  const art = doc.createElement("div");
  art.className = "abu-home-art";
  art.setAttribute("aria-hidden", "true");
  const portal = doc.createElement("img");
  portal.src = "/assets/abu-portal-observatory-hero.webp";
  portal.alt = "";
  portal.decoding = "async";
  art.appendChild(portal);
  hero.append(copy, art);
  root.appendChild(hero);

  const dashboard = doc.createElement("div");
  dashboard.className = "abu-home-dashboard";
  const packBody = doc.createElement("div");
  if (collection) {
    const name = doc.createElement("strong");
    name.textContent = collection.name;
    const meta = doc.createElement("small");
    meta.textContent = `${collection.unitCount} unidades · ${collection.traitCount} traços · v${collection.version}`;
    packBody.append(name, meta, statusBadge(collection.favorite ? "Favorita" : "Instalada", "success"));
  } else {
    const none = doc.createElement("p");
    none.textContent = "Nenhuma coleção instalada. Crie ou importe uma para começar.";
    packBody.appendChild(none);
  }
  dashboard.appendChild(panel("Coleção ativa", packBody));

  const replayBody = doc.createElement("div");
  if (recent) {
    const label = doc.createElement("strong");
    label.textContent = `Última partida: ${replayResultLabel(recent.result)}`;
    const open = button("Ver replays", "quiet", undefined, "home:replays");
    open.addEventListener("click", actions.onOpenReplays);
    replayBody.append(label, open);
  } else {
    const none = doc.createElement("p");
    none.textContent = "Seu primeiro combate aparecerá aqui.";
    replayBody.appendChild(none);
  }
  dashboard.appendChild(panel("Replays recentes", replayBody));

  const quick = doc.createElement("div");
  quick.className = "home-quick-actions";
  const play = button("Jogar", "primary", undefined, "home:play");
  play.addEventListener("click", () => {
    if (recent) actions.onContinueMatch(recent.id);
    else actions.onChooseCollection();
  });
  const browse = button("Coleções", "secondary", undefined, "home:browse");
  browse.addEventListener("click", actions.onChooseCollection);
  quick.append(play, browse);
  dashboard.appendChild(panel("Ações rápidas", quick));
  root.appendChild(dashboard);
}
