/** Typed product routes: parse/serialize plus history navigation. */

export type Route =
  | { name: "public" }
  | { name: "docs"; slug?: string }
  | { name: "not-found"; path: string }
  | { name: "home" }
  | { name: "onboarding" }
  | { name: "play" }
  | { name: "collections" }
  | { name: "collection"; id: string }
  | { name: "workshop" }
  | { name: "lobby" }
  | { name: "match"; id?: string }
  | { name: "result"; id: string }
  | { name: "replays" }
  | { name: "replay"; id: string }
  | { name: "profile" }
  | { name: "settings" };

export type RouteName = Route["name"];

/** Back-compat aliases for the pre-Task-1 shell/main. */
export type AppRoute = Route;
export type ClientScreen =
  | "home"
  | "onboarding"
  | "play"
  | "collections"
  | "workshop"
  | "lobby"
  | "replays"
  | "profile"
  | "settings";
export type DocsPage = string;

function stripSuffix(input: string): string {
  const withoutQuery = input.split("?", 1)[0] ?? "/";
  const withoutHash = withoutQuery.split("#", 1)[0] ?? "/";
  return withoutHash === "" ? "/" : withoutHash;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseRoute(input: string): Route {
  const pathname = stripSuffix(input);

  if (pathname === "/" || pathname === "") return { name: "public" };

  if (pathname === "/docs" || pathname === "/docs/") return { name: "docs" };
  if (pathname.startsWith("/docs/")) {
    const slug = decodeSegment(pathname.slice("/docs/".length).split("/")[0] ?? "");
    if (slug === "data-format") return { name: "docs", slug: "mod-schema" };
    if (slug) return { name: "docs", slug };
    return { name: "docs" };
  }

  if (pathname === "/app" || pathname === "/app/") return { name: "home" };
  if (!pathname.startsWith("/app/")) return { name: "not-found", path: pathname };

  const rest = pathname.slice("/app/".length).replace(/\/+$/, "");
  if (rest === "") return { name: "home" };
  if (rest === "onboarding") return { name: "onboarding" };
  if (rest === "play") return { name: "play" };
  if (rest === "collections") return { name: "collections" };
  if (rest === "workshop") return { name: "workshop" };
  if (rest === "lobby") return { name: "lobby" };
  if (rest === "replays") return { name: "replays" };
  if (rest === "profile") return { name: "profile" };
  if (rest === "settings") return { name: "settings" };
  if (rest === "match") return { name: "match" };

  if (rest.startsWith("result/")) {
    const id = decodeSegment(rest.slice("result/".length).split("/")[0] ?? "");
    if (id) return { name: "result", id };
    return { name: "not-found", path: pathname };
  }

  if (rest.startsWith("collections/")) {
    const id = decodeSegment(rest.slice("collections/".length).split("/")[0] ?? "");
    if (id) return { name: "collection", id };
    return { name: "not-found", path: pathname };
  }
  if (rest.startsWith("match/")) {
    const id = decodeSegment(rest.slice("match/".length).split("/")[0] ?? "");
    if (id) return { name: "match", id };
    return { name: "match" };
  }
  if (rest.startsWith("replays/")) {
    const id = decodeSegment(rest.slice("replays/".length).split("/")[0] ?? "");
    if (id) return { name: "replay", id };
    return { name: "not-found", path: pathname };
  }

  return { name: "not-found", path: pathname };
}

export function serializeRoute(route: Route): string {
  switch (route.name) {
    case "public":
      return "/";
    case "docs":
      return route.slug ? `/docs/${encodeURIComponent(route.slug)}` : "/docs";
    case "not-found":
      return route.path;
    case "home":
      return "/app";
    case "onboarding":
      return "/app/onboarding";
    case "play":
      return "/app/play";
    case "collections":
      return "/app/collections";
    case "collection":
      return `/app/collections/${encodeURIComponent(route.id)}`;
    case "workshop":
      return "/app/workshop";
    case "lobby":
      return "/app/lobby";
    case "match":
      return route.id ? `/app/match/${encodeURIComponent(route.id)}` : "/app/match";
    case "result":
      return `/app/result/${encodeURIComponent(route.id)}`;
    case "replays":
      return "/app/replays";
    case "replay":
      return `/app/replays/${encodeURIComponent(route.id)}`;
    case "profile":
      return "/app/profile";
    case "settings":
      return "/app/settings";
  }
}

/** Back-compat alias: previous shell/main used hrefForRoute. */
export function hrefForRoute(route: Route): string {
  return serializeRoute(route);
}

/** Push a typed route onto history and notify listeners. */
export function navigate(route: Route): void {
  const href = serializeRoute(route);
  if (typeof window !== "undefined") {
    if (window.location.pathname !== href) window.history.pushState({}, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
}

export class AppRouter {
  private listeners = new Set<(route: Route) => void>();
  private readonly windowRef: Window;

  constructor(windowRef: Window = window) {
    this.windowRef = windowRef;
  }

  current(): Route {
    const route = parseRoute(this.windowRef.location.pathname);
    const canonicalPath = serializeRoute(route);
    if (this.windowRef.location.pathname !== canonicalPath) this.windowRef.history.replaceState({}, "", canonicalPath);
    return route;
  }

  start(): void {
    this.windowRef.addEventListener("popstate", this.onPopState);
  }

  stop(): void {
    this.windowRef.removeEventListener("popstate", this.onPopState);
  }

  subscribe(listener: (route: Route) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  go(route: Route): void {
    const href = serializeRoute(route);
    if (this.windowRef.location.pathname !== href) this.windowRef.history.pushState({}, "", href);
    this.listeners.forEach((listener) => listener(route));
  }

  private readonly onPopState = (): void => {
    const route = this.current();
    this.listeners.forEach((listener) => listener(route));
  };
}
