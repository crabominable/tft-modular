/** Canonical, same-origin metadata shared by the static shell and app routes. */
import { serializeRoute, type Route } from "./router.ts";

export const APP_METADATA = {
  title: "ABU — Auto Battler Universe",
  description: "Crie coleções, monte seu time e explore partidas auto-battler em um universo modular.",
  themeColor: "#070d1f",
  canonicalPath: "/",
  ogImagePath: "/og-image.svg",
  iconPath: "/favicon.svg",
  manifestPath: "/manifest.webmanifest",
} as const;

/** Normalize a route into a same-origin canonical path; external URLs are never adopted. */
export function canonicalPathFor(pathname: string): string {
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.startsWith("//") || pathname.includes("\\")) return APP_METADATA.canonicalPath;
  const path = pathname.split(/[?#]/, 1)[0];
  return path || APP_METADATA.canonicalPath;
}

export type RouteMetadata = {
  title: string;
  description: string;
  canonicalPath: string;
  ogImagePath: string;
  ogUrlPath: string;
};

/** Route metadata is derived from the typed route, never from URL input. */
export function metadataForRoute(route: Route): RouteMetadata {
  let title: string = APP_METADATA.title;
  let description: string = APP_METADATA.description;
  switch (route.name) {
    case "docs":
      title = route.slug ? `Documentação · ${route.slug} · ABU` : "Documentação · ABU";
      description = route.slug ? `Guia ${route.slug} do Auto Battler Universe.` : "Guias do Auto Battler Universe.";
      break;
    case "not-found":
      title = "Página não encontrada · ABU";
      description = "A rota solicitada não existe no Auto Battler Universe.";
      break;
    case "home":
      title = "Início · ABU";
      description = "Visão geral do seu universo de auto-battler.";
      break;
    case "onboarding":
      title = "Primeiros passos · ABU";
      description = "Configure seu perfil e descubra o Auto Battler Universe.";
      break;
    case "play":
      title = "Jogar · ABU";
      description = "Prepare uma partida local de auto-battler modular.";
      break;
    case "collections":
      title = "Coleções · ABU";
      description = "Explore e valide coleções de dados para partidas locais.";
      break;
    case "collection":
      title = "Coleção · ABU";
      description = "Detalhes de uma coleção validada para partidas locais.";
      break;
    case "workshop":
      title = "Workshop · ABU";
      description = "Crie ou importe uma coleção JSON validada.";
      break;
    case "lobby":
      title = "Treino local · ABU";
      description = "Prepare uma partida de treino local.";
      break;
    case "match":
      title = "Partida · ABU";
      description = "Partida auto-battler no Auto Battler Universe.";
      break;
    case "result":
      title = "Resultado · ABU";
      description = "Resultado e replay de uma partida local.";
      break;
    case "replays":
    case "replay":
      title = "Replays · ABU";
      description = "Replays locais verificáveis do Auto Battler Universe.";
      break;
    case "profile":
      title = "Perfil · ABU";
      description = "Seu perfil de jogador no Auto Battler Universe.";
      break;
    case "settings":
      title = "Configurações · ABU";
      description = "Preferências locais de apresentação e acessibilidade.";
      break;
    case "public":
      break;
  }
  const path = canonicalPathFor(serializeRoute(route));
  return { title, description, canonicalPath: path, ogImagePath: APP_METADATA.ogImagePath, ogUrlPath: path };
}

function setMetaContent(documentRef: Document, selector: string, content: string, attributes: Record<string, string>): void {
  let element = documentRef.head.querySelector<HTMLMetaElement>(selector);
  if (!element) {
    element = documentRef.createElement("meta");
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    documentRef.head.appendChild(element);
  }
  element.setAttribute("content", content);
}

/** Apply title, description, canonical and social metadata on every route render. */
export function applyRouteMetadata(documentRef: Document, route: Route): void {
  const metadata = metadataForRoute(route);
  documentRef.title = metadata.title;
  setMetaContent(documentRef, 'meta[name="description"]', metadata.description, { name: "description" });
  setMetaContent(documentRef, 'meta[property="og:title"]', metadata.title, { property: "og:title" });
  setMetaContent(documentRef, 'meta[property="og:description"]', metadata.description, { property: "og:description" });
  setMetaContent(documentRef, 'meta[property="og:url"]', metadata.ogUrlPath, { property: "og:url" });
  setMetaContent(documentRef, 'meta[property="og:image"]', metadata.ogImagePath, { property: "og:image" });
  setMetaContent(documentRef, 'meta[name="twitter:title"]', metadata.title, { name: "twitter:title" });
  setMetaContent(documentRef, 'meta[name="twitter:description"]', metadata.description, { name: "twitter:description" });
  setMetaContent(documentRef, 'meta[name="twitter:image"]', metadata.ogImagePath, { name: "twitter:image" });
  let canonical = documentRef.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!canonical) {
    canonical = documentRef.createElement("link");
    canonical.setAttribute("rel", "canonical");
    documentRef.head.appendChild(canonical);
  }
  canonical.setAttribute("href", metadata.canonicalPath);
}
